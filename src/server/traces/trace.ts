import "server-only";
import { pool } from "@/server/db/privileged";
import { isRunId } from "@/server/runs/run";
import { traceEntries, type StoredCall, type StoredEvent, type TraceEntry } from "./entries";
import { RUN_COLUMNS, RUN_TABLES, toItem, type RunItem } from "./list";

export type Trace = RunItem & {
  /** Model replies without a token count. */
  callsWithoutUsage: number;
  /** In the order in which they happened. */
  entries: TraceEntry[];
};

/** Null when it does not exist or belongs to another workspace; the two must look the same to the caller. */
export async function findTrace(workspaceId: string, runId: string): Promise<Trace | null> {
  if (!isRunId(runId)) return null;
  // One statement, so that all parts are from the same moment.
  const { rows: [row] } = await pool().query(
    `select ${RUN_COLUMNS},
       (select coalesce(jsonb_agg(jsonb_build_object('key', e.event_key, 'type', e.type, 'data', e.data, 'at', e.created_at)
            order by e.seq), '[]')
        from public.run_events e where e.workspace_id = $1 and e.run_id = r.id) as events,
       (select coalesce(jsonb_agg(jsonb_build_object('callKey', c.call_key, 'attempt', c.attempt, 'tool', c.tool,
            'arguments', c.arguments, 'status', c.status, 'summary', c.summary, 'durationMs', c.duration_ms, 'at', c.created_at)
            order by c.created_at, c.call_key, c.attempt), '[]')
        from public.tool_calls c where c.workspace_id = $1 and c.run_id = r.id) as calls
     from ${RUN_TABLES} where r.workspace_id = $1 and r.id = $2`,
    [workspaceId, runId],
  );
  if (!row) return null;
  const timed = <T extends { at: string }>(one: T): T => ({ ...one, at: new Date(one.at).toISOString() });
  return {
    ...toItem(row),
    callsWithoutUsage: row.calls_without_usage,
    entries: traceEntries((row.events as StoredEvent[]).map(timed), (row.calls as StoredCall[]).map(timed)),
  };
}
