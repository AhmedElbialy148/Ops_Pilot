import "server-only";
import { pool } from "@/server/db/privileged";
import { findRun, type Run } from "./run";

/**
 * SQL for the ID of the run that holds the current result of an investigation: the latest one with findings, whatever
 * became of it or of later ones. A run that fails, is cancelled or finds no cause does not replace what is known.
 * Whatever shows, cites or builds on "the findings" of an investigation uses this. Both arguments are SQL.
 */
export const currentResultSql = (workspaceId: string, investigationId: string) =>
  `select current.id from public.runs current
   where current.workspace_id = ${workspaceId} and current.investigation_id = ${investigationId} and current.kind = 'initial'
     and exists (select 1 from public.findings f where f.workspace_id = current.workspace_id and f.run_id = current.id)
   order by current.created_at desc, current.id desc limit 1`;

/** The run with the current findings and their evidence. Null when no run of this investigation has any. */
export async function currentResult(workspaceId: string, investigationId: string): Promise<Run | null> {
  const { rows: [run] } = await pool().query(currentResultSql("$1", "$2"), [workspaceId, investigationId]);
  return run ? findRun(workspaceId, run.id) : null;
}
