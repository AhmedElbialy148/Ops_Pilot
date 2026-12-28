import "server-only";
import { transaction } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { endRun, isApproved, isGone } from "./lease";
import { isRunId, runNotFound, summarySql, toSummary, type RunSummary } from "./run";

/** Ends an active run at once, also while it waits for a decision. The server that works on it can save nothing more and notices within seconds. */
export async function cancelRun({ workspaceId }: { workspaceId: string }, runId: string): Promise<RunSummary> {
  if (!isRunId(runId)) throw runNotFound();
  return transaction(async (db) => {
    const { rows: [run] } = await db.query(
      `select r.status from public.runs own, private.lock_run(own.id) r where own.workspace_id = $1 and own.id = $2`,
      [workspaceId, runId]);
    if (!run) throw runNotFound();
    const summary = async () =>
      toSummary((await db.query(`${summarySql("public.runs")} where r.workspace_id = $1 and r.id = $2`, [workspaceId, runId])).rows[0]);
    if (!["queued", "running", "waiting_approval"].includes(run.status)) {
      throw new ProblemError("state_conflict", "This investigation has already ended.", { current: await summary() });
    }
    // An approval is a promise that the ticket is created.
    if (await isApproved(db, { workspaceId, runId })) {
      throw new ProblemError("state_conflict", "The ticket was approved, so this investigation can no longer be cancelled.", { current: await summary() });
    }
    await endRun(db, { workspaceId, runId }, "cancelled");
    return summary();
  }).catch((error) => {
    throw isGone(error) ? runNotFound() : error;
  });
}
