import "server-only";
import type { PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { parse } from "@/server/http/validate";
import { lockProject } from "@/server/intake/intake";
import { findIncident, incidentNotFound, isIncidentId, type IncidentLink, type IncidentOfProject } from "./incident";
import { MOVES, STATUSES, type Status, type Viewer } from "./vocabulary";

/** Stops a script from filling the database by reopening one incident again and again. */
const MAX_CHANGES = 100;

const changeSchema = z.strictObject({
  status: z.enum(STATUSES),
  /** The status the person saw when they decided. */
  expectedStatus: z.enum(STATUSES),
});

/** `current` in a 409 reply. */
export type StatusConflict = IncidentOfProject & {
  /** Set when reopening was refused because this newer incident is active for the same failure. */
  activeIncident?: IncidentLink;
};

/** Changes the status and adds it to the timeline, or refuses with the current state and changes nothing. */
export async function changeStatus(viewer: Viewer, id: string, input: unknown): Promise<IncidentOfProject> {
  if (!isIncidentId(id)) throw incidentNotFound();
  const { status: to, expectedStatus } = parse(changeSchema, input);

  return transaction(async (client) => {
    const found = await client.query("select project_id from public.incidents where workspace_id = $1 and id = $2", [
      viewer.workspaceId, id,
    ]);
    if (!found.rows[0]) throw incidentNotFound();
    // Before the incident is locked or its status read: see the lock order in the detection migration.
    await lockProject(client, found.rows[0].project_id);
    const { rows } = await client.query(
      `select status, project_id, fingerprint from public.incidents
       where workspace_id = $1 and id = $2 for no key update`,
      [viewer.workspaceId, id],
    );
    if (!rows[0]) throw incidentNotFound();
    const { status: from, project_id, fingerprint } = rows[0] as {
      status: Status; project_id: string; fingerprint: string;
    };

    const refuse = async (detail: string, activeIncident?: IncidentLink) => {
      const current: StatusConflict = { ...(await findIncident(viewer, id, client))!, ...(activeIncident && { activeIncident }) };
      return new ProblemError("state_conflict", detail, { current });
    };
    if (from !== expectedStatus) throw await refuse(`The status has changed. This incident is now ${from}.`);
    if (from === "closed") throw await refuse("This incident is closed. That is final.");
    if (!MOVES[from].includes(to)) throw await refuse(`An incident cannot go from ${from} to ${to}.`);
    if (to === "open") {
      const active = await client.query(
        `select id, number from public.incidents
         where workspace_id = $1 and project_id = $2 and fingerprint = $3 and status in ('open', 'investigating')`,
        [viewer.workspaceId, project_id, fingerprint],
      );
      if (active.rows[0]) {
        throw await refuse(
          `Incident #${active.rows[0].number} is already active for the same failure, so this one stays resolved.`,
          active.rows[0],
        );
      }
    }

    // Closing is always possible: it is the last change an incident can have.
    if (to !== "closed") {
      const { rows: [{ changes }] } = await client.query(
        `select count(*)::int as changes from public.incident_events
         where workspace_id = $1 and incident_id = $2 and kind = 'status_changed'`,
        [viewer.workspaceId, id],
      );
      if (changes >= MAX_CHANGES) {
        throw new ProblemError(
          "rate_limited", `The status has changed ${MAX_CHANGES} times. This incident can now only be closed.`,
        );
      }
    }

    await saveStatus(client, viewer, id, from, to);
    return (await findIncident(viewer, id, client))!;
  });
}

/** Saves the change and its timeline entry. The caller holds the locks of changeStatus() and has checked the move. */
export async function saveStatus(client: PoolClient, viewer: Viewer, id: string, from: Status, to: Status): Promise<void> {
  // Read once the locks are held, and as text to keep the microseconds.
  const { rows: [{ now }] } = await client.query("select clock_timestamp()::text as now");
  await client.query(
    `update public.incidents set status = $3,
       resolved_at = case $3 when 'resolved' then $4::timestamptz when 'closed' then resolved_at end,
       closed_at = case $3 when 'closed' then $4::timestamptz end
     where workspace_id = $1 and id = $2`,
    [viewer.workspaceId, id, to, now],
  );
  await client.query(
    `insert into public.incident_events (workspace_id, incident_id, seq, kind, details, actor_id, created_at)
     select $1::uuid, $2::uuid, coalesce(max(seq), 0) + 1, 'status_changed', $3::jsonb, $4::uuid, $5::timestamptz
     from public.incident_events where workspace_id = $1 and incident_id = $2`,
    [viewer.workspaceId, id, JSON.stringify({ from, to }), viewer.userId, now],
  );
}
