import "server-only";
import type { Session } from "@/server/auth/session";
import { pool } from "@/server/db/privileged";
import type { ProblemCode } from "@/server/http/problem";
import { runsLeft } from "@/server/runs/limits";
import { findRun, latestRun, type EvidenceItem, type Run, type RunSummary } from "@/server/runs/run";
import { RECORDED_EXAMPLE } from "./recorded";

/** One stored progress event, as the run's event stream sends it. */
export type RunEvent = { seq: number; type: string; data: Record<string, unknown> };

/** What the screen needs of a run that has ended or paused. The text of the evidence is loaded when it is opened. */
export type RunResult = Pick<Run, "status" | "partial" | "notices" | "failure" | "findings"> & {
  evidence: Omit<EvidenceItem, "snapshot">[];
};

/** Why an investigation cannot start, with the codes that start-run answers with. */
export type Blocked = Extract<
  ProblemCode, "state_conflict" | "ai_not_allowed" | "guest_runs_disabled" | "run_limit_reached" | "daily_limit_reached">;

export type Workbench = {
  /** The latest investigation of the incident. `result` is null while it is active. */
  run: (RunSummary & { events: RunEvent[]; result: RunResult | null }) | null;
  blocked: Blocked | null;
  /** Null for the owner, who has no limit. */
  runsLeft: number | null;
  /** Simulated failures work only in the demo shop. */
  demo: boolean;
  /** The incident with the recorded example, if this workspace has one. */
  exampleId: string | null;
};

/** Everything that the investigation panel of an incident starts from. */
export async function workbench(viewer: Pick<Session, "workspaceId" | "role" | "runsUsed">, incidentId: string): Promise<Workbench> {
  const { workspaceId } = viewer;
  const [{ rows: [about] }, latest] = await Promise.all([
    pool().query(
      `select i.status, p.kind, p.ai_allowed,
         (select v.incident_id from public.runs r
          join public.investigations v on v.id = r.investigation_id and v.workspace_id = r.workspace_id
          where r.workspace_id = $1 and r.notices @> $3 limit 1) as example_id
       from public.incidents i join public.projects p on p.id = i.project_id and p.workspace_id = i.workspace_id
       where i.workspace_id = $1 and i.id = $2`,
      [workspaceId, incidentId, JSON.stringify([{ code: RECORDED_EXAMPLE }])]),
    latestRun(workspaceId, incidentId),
  ]);
  const left = runsLeft(viewer.role, viewer.runsUsed);
  return {
    run: latest && await withProgress(workspaceId, latest),
    // In the order in which startRun() refuses. The limit of the day is known only when a run is started.
    blocked: about.status === "closed" ? "state_conflict"
      : about.kind !== "demo" && !about.ai_allowed ? "ai_not_allowed"
      : left !== null && process.env.GUEST_RUNS_ENABLED !== "on" ? "guest_runs_disabled"
      : left === 0 ? "run_limit_reached"
      : null,
    runsLeft: left,
    demo: about.kind === "demo",
    exampleId: about.example_id,
  };
}

async function withProgress(workspaceId: string, latest: RunSummary) {
  const [run, { rows: events }] = await Promise.all([
    findRun(workspaceId, latest.id),
    pool().query("select seq, type, data from public.run_events where workspace_id = $1 and run_id = $2 order by seq",
      [workspaceId, latest.id]),
  ]);
  return { ...latest, events: events as RunEvent[], result: run && run.status !== "queued" && run.status !== "running" ? resultOf(run) : null };
}

function resultOf({ status, partial, notices, failure, findings, evidence }: Run): RunResult {
  return {
    status, partial, notices, failure, findings,
    evidence: evidence.map(({ id, label, kind, locator, occurredAt }) => ({ id, label, kind, locator, occurredAt })),
  };
}
