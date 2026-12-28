import "server-only";
import { AgentError, investigate, type InvestigateOptions } from "@/server/agent/investigate";
import { ChatError } from "@/server/ai/chat";
import { describe } from "@/server/http/problem";
import { checkpointer } from "./checkpoints";
import type { FailureCode } from "./failures";
import { LEASE_MS, LeaseLost, takeLease, type Lease, type RunRef } from "./lease";

/** A step takes at most 60 seconds, and Vercel ends a function after 300. */
export const SEGMENT_MS = 200_000;
/** Also how soon a cancelled run stops asking the model. */
const RENEW_MS = 3_000;
/** After an unexpected failure, so that a run cannot fail many times a second. */
const PAUSE_MS = 5_000;

export type SegmentOptions = Pick<InvestigateOptions, "model" | "tools" | "timing"> & {
  /** No step starts after this. */
  segmentMs?: number;
  /** For tests. */
  leaseMs?: number;
  renewMs?: number;
};

/**
 * Advances the run until it ends, needs a person's decision or the time is up. Does nothing when another server is at it, so anyone may call it at
 * any time. Never fails: whatever happens is in the run's record or in the log.
 */
export async function advanceRun(
  run: RunRef, { segmentMs = SEGMENT_MS, leaseMs = LEASE_MS, renewMs = RENEW_MS, ...agent }: SegmentOptions = {},
): Promise<void> {
  try {
    const started = performance.now();
    const lease = await takeLease(run, leaseMs);
    if (!lease) return;
    const lost = new AbortController();
    const stopRenewing = keepRenewing(lease, renewMs, () => lost.abort());
    let status;
    try {
      ({ status } = await investigate({
        ...agent, ...run, simulateFailure: lease.simulateFailure, signal: lost.signal,
        checkpointer: checkpointer(lease.write), write: lease.write,
        emit: ({ key, type, data }) =>
          lease.write(async (db) => {
            await db.query("select private.add_run_event($1, $2, $3, $4)", [run.runId, key, type, JSON.stringify(data)]);
          }),
        shouldStop: () => performance.now() - started >= segmentMs,
      }));
    } catch (error) {
      if (error instanceof LeaseLost) return;
      logFailure(run, error);
      stopRenewing();
      const code = failureOf(error);
      return await (code ? lease.fail(code) : lease.release(PAUSE_MS));
    } finally {
      stopRenewing();
    }
    await (status === "finished" ? lease.complete() : status === "waiting" ? lease.wait() : lease.release());
  } catch (error) {
    // Without the lease there is nothing to do. With any other failure, the lease runs out by itself.
    if (!(error instanceof LeaseLost)) logFailure(run, error);
  }
}

/** Null for a failure that may pass, such as a lost connection to the database. */
function failureOf(error: unknown): FailureCode | null {
  if (error instanceof ChatError) return `provider_${error.code}`;
  if (error instanceof AgentError) return error.code;
  return null;
}

function keepRenewing(lease: Lease, everyMs: number, onLost: () => void): () => void {
  let timer: NodeJS.Timeout;
  let stopped = false;
  const next = () => {
    if (!stopped) timer = setTimeout(renew, everyMs);
  };
  const renew = async () => {
    // A failed request proves nothing. If the database stays away, the lease runs out and every write is refused.
    const held = await lease.renew().catch(() => true);
    if (held) next();
    else if (!stopped) onLost();
  };
  next();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

function logFailure({ runId }: RunRef, error: unknown) {
  console.error(JSON.stringify({ level: "error", event: "run_segment_failed", runId, error: describe(error) }));
}
