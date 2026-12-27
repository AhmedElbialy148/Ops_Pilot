import "server-only";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool, transaction } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { describeRule, lockProject, storeBatch } from "@/server/intake/intake";
import { SCENARIOS } from "./scenarios";

/** Enough to try every failure twice. */
const FAILURES_PER_WINDOW = 10;
const WINDOW_SECONDS = 5 * 60;
/** Bounds how much one guest can store before their workspace is deleted. */
const FAILURES_PER_GUEST = 100;

export type ShopIncident = {
  id: string;
  number: number;
  service: string;
  severity: "critical" | "high";
  rule: string;
};

export type ShopPart = {
  key: string;
  name: string;
  service: string;
  effect: string;
  action: string;
  incident: ShopIncident | null;
};

export type Breakage = {
  /** Null only if the project's threshold was raised above what one click sends. */
  incident: ShopIncident | null;
  /** False when the errors were added to an incident that was already active. */
  opened: boolean;
  /** What the broken service just logged. */
  activity: { at: string; message: string }[];
};

/** Each part of the shop, with its active incident if it is failing. */
export async function shopStatus(workspaceId: string): Promise<ShopPart[]> {
  const incidents = await activeIncidents(pool(), workspaceId);
  return SCENARIOS.map(({ key, name, service, effect, action }) => ({
    key, name, service, effect, action, incident: incidents.get(service) ?? null,
  }));
}

/** Sends one failure's logs and changes through the same intake that real apps use. */
export async function breakShop(workspaceId: string, key: string): Promise<Breakage> {
  const scenario = SCENARIOS.find((candidate) => candidate.key === key);
  if (!scenario) throw new ProblemError("not_found", "The demo shop has no such failure.");

  return transaction(async (client) => {
    const { rows } = await client.query(
      `select p.id, w.kind as workspace_kind from public.projects p join public.workspaces w on w.id = p.workspace_id
       where p.workspace_id = $1 and p.kind = 'demo' order by p.created_at limit 1`,
      [workspaceId],
    );
    if (!rows[0]) throw new ProblemError("not_found", "This workspace has no demo shop.");
    const projectId: string = rows[0].id;
    // Locked until the batch is stored, so that simultaneous clicks cannot pass a limit together.
    await lockProject(client, projectId);
    await refuseTooOften(client, projectId, rows[0].workspace_kind === "guest");

    const { logs, changes } = scenario.build(new Date());
    // While the part is already failing, nothing new was changed. More errors arrive, that is all.
    const failing = (await activeIncidents(client, workspaceId)).has(scenario.service);
    const { opened } = await storeBatch(client, projectId, {
      batchId: `demo:${key}:${randomUUID()}`,
      logs,
      ...(!failing && { changes }),
    });
    const incident = (await activeIncidents(client, workspaceId)).get(scenario.service) ?? null;
    return {
      incident,
      opened: incident !== null && opened.includes(incident.id),
      activity: logs
        .filter((log) => log.service === scenario.service && (log.level === "error" || log.level === "fatal"))
        .map(({ timestamp, message }) => ({ at: timestamp, message })),
    };
  });
}

async function refuseTooOften(client: PoolClient, projectId: string, isGuest: boolean) {
  const { rows } = await client.query(
    `select count(*)::int as total, count(*) filter (where recent)::int as used,
            ceil(extract(epoch from min(received_at) filter (where recent) - clock_timestamp()) + $2)::int as wait
     from (select received_at, received_at > clock_timestamp() - make_interval(secs => $2) as recent
           from public.intake_batches where project_id = $1) batches`,
    [projectId, WINDOW_SECONDS],
  );
  // No Retry-After: waiting does not help.
  if (isGuest && rows[0].total >= FAILURES_PER_GUEST) {
    throw new ProblemError(
      "rate_limited",
      `This demo has used all ${FAILURES_PER_GUEST} of its failures. Leave the demo and start a new one to continue.`,
    );
  }
  if (rows[0].used < FAILURES_PER_WINDOW) return;
  const seconds = Math.max(1, rows[0].wait);
  throw new ProblemError("rate_limited", `The shop was broken many times. Try again in ${seconds} seconds.`, {
    retryAfterSeconds: seconds,
  });
}

/** Active incidents of the workspace's demo shop, by service. */
async function activeIncidents(db: Pick<PoolClient, "query">, workspaceId: string): Promise<Map<string, ShopIncident>> {
  const { rows } = await db.query(
    `select i.id, i.number, i.service, i.severity, i.error_threshold, i.window_minutes
     from public.incidents i join public.projects p on p.id = i.project_id
     where i.workspace_id = $1 and p.kind = 'demo' and i.status in ('open', 'investigating')`,
    [workspaceId],
  );
  return new Map(
    rows.map(({ id, number, service, severity, error_threshold, window_minutes }) => [
      service,
      { id, number, service, severity, rule: describeRule(error_threshold, window_minutes) },
    ]),
  );
}
