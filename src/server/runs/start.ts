import "server-only";
import { z } from "zod";
import { AI_OFF, hasConsent } from "@/server/ai/provider";
import { expireProposals } from "@/server/approvals/expiry";
import type { Session } from "@/server/auth/session";
import { transaction } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { parse } from "@/server/http/validate";
import { incidentNotFound, isIncidentId } from "@/server/incidents/incident";
import { saveStatus } from "@/server/incidents/status";
import { lockProject } from "@/server/intake/intake";
import { countGuestRun, runsLeft } from "./limits";
import { activeRun, summarySql, toSummary, type RunSummary } from "./run";

const startSchema = z.strictObject({ simulateFailure: z.literal("search_logs").optional() });

export type StartedRun = RunSummary & {
  /** Null for the owner, who has no limit. */
  runsLeft: number | null;
};

/**
 * Adds an investigation run and counts it, or returns the one that is active already and counts nothing. `isNew` says
 * which. The run waits until a server takes it with advanceRun().
 */
export async function startRun(
  viewer: Pick<Session, "workspaceId" | "userId" | "role">, incidentId: string, input: unknown,
): Promise<{ run: StartedRun; isNew: boolean }> {
  if (!isIncidentId(incidentId)) throw incidentNotFound();
  const { simulateFailure } = parse(startSchema, input);
  const { workspaceId } = viewer;
  // A run whose proposal has expired is over, and must not count as active below.
  await expireProposals(workspaceId);

  return transaction(async (db) => {
    // The strongest lock on the workspace comes first (see lockProject). It also puts the workspace's starts in a row.
    const { rows: [workspace] } = await db.query(
      `select runs_used, coalesce(expires_at <= clock_timestamp(), false) as expired
       from public.workspaces where id = $1 for no key update`, [workspaceId]);
    if (!workspace || workspace.expired) throw new ProblemError("workspace_expired", "This demo has ended. Start a new one.");
    const { rows: [found] } = await db.query(
      `select i.project_id, p.kind from public.incidents i
       join public.projects p on p.id = i.project_id and p.workspace_id = i.workspace_id
       where i.workspace_id = $1 and i.id = $2`, [workspaceId, incidentId]);
    if (!found) throw incidentNotFound();
    if (simulateFailure && found.kind !== "demo") {
      const message = "Simulated failures work only in the demo shop.";
      throw new ProblemError("validation", message, { errors: [{ field: "simulateFailure", message }] });
    }

    const active = await activeRun(workspaceId, incidentId, db);
    if (active) return { run: { ...active, runsLeft: runsLeft(viewer.role, workspace.runs_used) }, isNew: false };

    await lockProject(db, found.project_id);
    const { rows: [incident] } = await db.query(
      `select i.status, p.ai_allowed, p.ai_consent_provider from public.incidents i
       join public.projects p on p.id = i.project_id and p.workspace_id = i.workspace_id
       where i.workspace_id = $1 and i.id = $2 for no key update of i`, [workspaceId, incidentId]);
    if (!incident) throw incidentNotFound();
    if (incident.status === "closed") {
      throw new ProblemError("state_conflict", "This incident is closed, so it cannot be investigated any more.");
    }
    if (found.kind !== "demo" && !hasConsent(incident)) throw new ProblemError("ai_not_allowed", AI_OFF);

    await db.query(
      "insert into public.investigations (workspace_id, incident_id) values ($1, $2) on conflict (workspace_id, incident_id) do nothing",
      [workspaceId, incidentId]);
    if (incident.status === "open") await saveStatus(db, viewer, incidentId, "open", "investigating");
    if (viewer.role !== "owner") await countGuestRun(db, workspaceId, workspace.runs_used);
    const { rows: [added] } = await db.query(
      `with r as (
         insert into public.runs (workspace_id, investigation_id, kind, simulate_failure)
         select workspace_id, id, 'initial', $3 from public.investigations where workspace_id = $1 and incident_id = $2
         returning *)
       ${summarySql("r")}`, [workspaceId, incidentId, simulateFailure ?? null]);
    return { run: { ...toSummary(added), runsLeft: runsLeft(viewer.role, workspace.runs_used + 1) }, isNew: true };
  });
}
