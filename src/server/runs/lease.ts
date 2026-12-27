import "server-only";
import type { PoolClient } from "pg";
import { threadId } from "@/server/agent/investigate";
import type { Write } from "@/server/agent/store";
import type { ToolName } from "@/server/agent/tools";
import { pool, transaction } from "@/server/db/privileged";
import { describeFailure, isGivenBack, type FailureCode } from "./failures";

type Db = Pick<PoolClient, "query">;
export type RunRef = { workspaceId: string; runId: string };

/** How long other servers wait after this one falls silent. */
export const LEASE_MS = 30_000;
/** Far more than a run needs. Stops one that fails in the same place each time. */
const MAX_SEGMENTS = 20;

/** This server may no longer advance the run: it was cancelled or deleted, or another server took over. */
export class LeaseLost extends Error {
  override name = "LeaseLost";
}

export type Lease = RunRef & {
  simulateFailure?: ToolName;
  /** Runs `work` in a transaction, but only while this server holds the lease. Otherwise fails with LeaseLost. */
  write: Write;
  /** False once the lease is lost. */
  renew(): Promise<boolean>;
  /** Lets the next segment start, at once or after a pause. */
  release(pauseMs?: number): Promise<void>;
  complete(): Promise<void>;
  fail(code: FailureCode): Promise<void>;
};

/** Adds the event in the same transaction as the change, so that no stream can miss it. */
export async function addStatusEvent(db: Db, runId: string, status: string, failure: string | null = null) {
  const data = { status, ...(failure && { failure: describeFailure(failure) }) };
  await db.query("select private.add_run_event($1, $2, 'run_status', $3)", [runId, `run_status:${status}`, JSON.stringify(data)]);
}

/** Ends the run for good. The caller has locked it. */
export async function endRun(
  db: Db, { workspaceId, runId }: RunRef, status: "completed" | "failed" | "cancelled", failure: FailureCode | null = null,
) {
  await db.query(
    `update public.runs set status = $3, failure = $4, lease_until = null,
       progress_at = clock_timestamp(), finished_at = clock_timestamp()
     where workspace_id = $1 and id = $2`,
    [workspaceId, runId, status, failure],
  );
  await addStatusEvent(db, runId, status, failure);
  await db.query("select private.delete_checkpoints($1)", [threadId(workspaceId, runId)]);
}

/**
 * Takes the run over if it is active and no other server holds it. Null otherwise. Every lease has its own segment
 * number, and all times are compared on the database's clock.
 */
export async function takeLease({ workspaceId, runId }: RunRef, leaseMs = LEASE_MS): Promise<Lease | null> {
  const taken = await transaction(async (db) => {
    const { rows: [run] } = await db.query(
      `select r.status, r.segment, r.simulate_failure,
              r.status in ('queued', 'running') and coalesce(r.lease_until <= clock_timestamp(), true) as free
       from public.runs own, private.lock_run(own.id) r where own.workspace_id = $1 and own.id = $2`,
      [workspaceId, runId],
    );
    if (!run?.free) return null;
    if (run.segment >= MAX_SEGMENTS) {
      await endRun(db, { workspaceId, runId }, "failed", "internal");
      return null;
    }
    await db.query(
      `update public.runs set status = 'running', segment = segment + 1,
         lease_until = clock_timestamp() + make_interval(secs => $3::float8 / 1000),
         started_at = coalesce(started_at, clock_timestamp()), progress_at = clock_timestamp()
       where workspace_id = $1 and id = $2`,
      [workspaceId, runId, leaseMs],
    );
    if (run.status === "queued") await addStatusEvent(db, runId, "running");
    return { segment: run.segment + 1, simulateFailure: run.simulate_failure ?? undefined };
  }).catch((error) => {
    if (isGone(error)) return null;
    throw error;
  });
  if (!taken) return null;
  const { segment, simulateFailure } = taken;

  const HELD = "workspace_id = $1 and id = $2 and segment = $3 and status = 'running' and lease_until > clock_timestamp()";
  const mine = [workspaceId, runId, segment];
  const until = (ms: number) =>
    pool().query(
      `update public.runs set lease_until = clock_timestamp() + make_interval(secs => $4::float8 / 1000) where ${HELD}`, [...mine, ms]);

  const held = async (db: Db) => {
    // Locked first: until this transaction ends, nobody can take over.
    await db.query("select private.lock_run($1)", [runId]);
    const { rowCount } = await db.query(`select 1 from public.runs where ${HELD}`, mine);
    if (!rowCount) throw new LeaseLost();
  };
  const orLost = (error: unknown): never => {
    throw isGone(error) ? new LeaseLost() : error;
  };
  return {
    workspaceId, runId, simulateFailure,
    write: (work) =>
      transaction(async (db) => {
        await held(db);
        return work(db);
      }).catch(orLost),
    renew: async () => (await until(leaseMs)).rowCount === 1,
    release: async (pauseMs = 0) => void (await until(pauseMs)),
    complete: () =>
      transaction(async (db) => {
        await held(db);
        await endRun(db, { workspaceId, runId }, "completed");
      }).catch(orLost),
    fail: (code) =>
      transaction(async (db) => {
        // Before the run is locked: starting a run also locks the workspace first.
        if (isGivenBack(code)) await db.query("select 1 from public.workspaces where id = $1 for no key update", [workspaceId]);
        await held(db);
        await endRun(db, { workspaceId, runId }, "failed", code);
        // Once, because a run ends once. The count of the day stays, which bounds the calls to a failing provider.
        if (isGivenBack(code)) {
          await db.query(
            "update public.workspaces set runs_used = runs_used - 1 where id = $1 and kind = 'guest' and runs_used > 0", [workspaceId]);
        }
      }).catch(orLost),
  };
}

/** Raised by private.lock_run() when the run, or its workspace, was deleted. */
export const isGone = (error: unknown) => (error as { code?: unknown } | null)?.code === "P0002";
