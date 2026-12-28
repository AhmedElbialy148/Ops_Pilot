import "server-only";
import { pool, transaction } from "@/server/db/privileged";
import { describe, ProblemError } from "@/server/http/problem";
import type { RunRef } from "./lease";
import { runNotFound } from "./run";

/** Open event streams, on all servers together. A page has one for its investigation and one for an active question. */
export const STREAMS_PER_RUN = 3;
export const STREAMS_PER_WORKSPACE = 6;
/** How long the place of a stream whose server stopped stays taken. */
const PLACE_MS = 30_000;
/** One small write per stream in this time. */
export const KEEP_MS = 10_000;

export type Place = {
  /** False when the place expired and may belong to another stream by now. */
  keep(): Promise<boolean>;
  /** Never fails: a place that cannot be given back expires. */
  release(): Promise<void>;
};

/** Takes a place for one more stream, or refuses with 429 when the run or the workspace has none left. */
export async function takePlace({ workspaceId, runId }: RunRef): Promise<Place> {
  const id = await transaction(async (db) => {
    // One at a time in a workspace, so that simultaneous requests cannot pass a limit together.
    await db.query("select pg_advisory_xact_lock(hashtextextended('run_streams:' || $1, 0))", [workspaceId]);
    await db.query("delete from public.run_streams where workspace_id = $1 and expires_at <= clock_timestamp()", [workspaceId]);
    const { rows: [place] } = await db.query(
      `insert into public.run_streams (workspace_id, run_id, expires_at)
       select $1, $2, clock_timestamp() + ${PLACE_MS} * interval '1 ms'
       from (select count(*) as all_runs, count(*) filter (where run_id = $2) as this_run
             from public.run_streams where workspace_id = $1) open
       where open.all_runs < ${STREAMS_PER_WORKSPACE} and open.this_run < ${STREAMS_PER_RUN}
       returning id`, [workspaceId, runId]);
    return place?.id as string | undefined;
  }).catch((error) => {
    // The run was deleted since it was read.
    throw (error as { code?: unknown }).code === "23503" ? runNotFound() : error;
  });
  if (!id) {
    throw new ProblemError("rate_limited", "Too many pages are following investigations. Close one, or wait a moment.", {
      retryAfterSeconds: PLACE_MS / 1_000,
    });
  }
  return {
    async keep() {
      const { rowCount } = await pool().query(
        `update public.run_streams set expires_at = clock_timestamp() + ${PLACE_MS} * interval '1 ms'
         where workspace_id = $1 and id = $2 and expires_at > clock_timestamp()`, [workspaceId, id]);
      return rowCount === 1;
    },
    async release() {
      try {
        await pool().query("delete from public.run_streams where workspace_id = $1 and id = $2", [workspaceId, id]);
      } catch (error) {
        console.warn(JSON.stringify({ level: "warn", event: "run_stream_not_released", error: describe(error) }));
      }
    },
  };
}
