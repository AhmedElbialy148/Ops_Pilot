import "server-only";
import { pool } from "@/server/db/privileged";

/**
 * Closes the proposals of a workspace that nobody answered in time, and completes their runs. Whatever shows a proposal
 * or its run, or depends on whether one still waits, calls this first. Between two visits, the hourly job does it.
 */
export async function expireProposals(workspaceId: string): Promise<void> {
  const { rows } = await pool().query(
    "select run_id from public.approvals where workspace_id = $1 and status = 'pending' and expires_at <= clock_timestamp()", [workspaceId]);
  for (const { run_id } of rows) {
    await pool().query("select private.close_if_abandoned($1)", [run_id]).catch((error: unknown) => {
      // Deleted meanwhile.
      if ((error as { code?: unknown }).code !== "P0002") throw error;
    });
  }
}
