import "server-only";
import type { PoolClient } from "pg";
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
  /** Pauses the run until a person decides about its proposal. Its saved state stays. */
  wait(): Promise<void>;
  complete(): Promise<void>;
  fail(code: FailureCode): Promise<void>;
};

/**
 * Adds the event in the same transaction as the change, so that no stream can miss it. An event is stored once for each
 * status, unless `again` says why the run has it a second time.
 */
export async function addStatusEvent(db: Db, runId: string, status: string, again?: string) {
  await db.query("select private.add_run_event($1, $2, 'run_status', $3)",
    [runId, ["run_status", status, ...(again ? [again] : [])].join(":"), JSON.stringify({ status })]);
}

/** Ends the run for good, and closes a proposal that still waits. The caller has locked the run. */
export async function endRun(db: Db, { runId }: RunRef, status: "completed" | "failed" | "cancelled", failure: FailureCode | null = null) {
  await db.query("select private.end_run($1, $2, $3)", [runId, status, failure && JSON.stringify(describeFailure(failure))]);
}

/** Whether a person approved this run's proposal. From then on, nothing but its ticket may be the end of the run. */
export const isApproved = async (db: Db, run: RunRef) => (await decisionOf(db, run)) === "approved";

async function decisionOf(db: Db, { workspaceId, runId }: RunRef): Promise<"approved" | "denied" | null> {
  const { rows: [row] } = await db.query(
    "select status from public.approvals where workspace_id = $1 and run_id = $2 and status in ('approved', 'denied')", [workspaceId, runId]);
  return row?.status ?? null;
}

/**
 * Ends a run that cannot go on. After a decision there is nothing left that may fail, such as for a missing AI key: the
 * run is completed, with its ticket if that was approved. False then. The caller has locked the run.
 */
async function giveUp(db: Db, run: RunRef, code: FailureCode): Promise<boolean> {
  const decision = await decisionOf(db, run);
  if (decision === "approved") await db.query("select private.create_ticket($1)", [run.runId]);
  await (decision ? endRun(db, run, "completed") : endRun(db, run, "failed", code));
  return !decision;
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
      await giveUp(db, { workspaceId, runId }, "internal");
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
    wait: () =>
      transaction(async (db) => {
        await held(db);
        await db.query(
          "update public.runs set status = 'waiting_approval', lease_until = null, progress_at = clock_timestamp() where workspace_id = $1 and id = $2",
          [workspaceId, runId]);
        await addStatusEvent(db, runId, "waiting_approval");
      }).catch(orLost),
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
        const failed = await giveUp(db, { workspaceId, runId }, code);
        // Once, because a run ends once. The count of the day stays, which bounds the calls to a failing provider.
        if (failed && isGivenBack(code)) {
          await db.query(
            "update public.workspaces set runs_used = runs_used - 1 where id = $1 and kind = 'guest' and runs_used > 0", [workspaceId]);
        }
      }).catch(orLost),
  };
}

/** Raised by private.lock_run() when the run, or its workspace, was deleted. */
export const isGone = (error: unknown) => (error as { code?: unknown } | null)?.code === "P0002";
