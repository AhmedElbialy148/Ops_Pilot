import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import { pool } from "@/server/db/privileged";
import { describe, ProblemError } from "@/server/http/problem";
import { SEGMENT_MS } from "./execute";
import type { RunRef } from "./lease";
import { isRunId, runNotFound, type RunStatus } from "./run";
import { KEEP_MS, takePlace, type Place } from "./streams";

const POLL_MS = 1_000;
/** Below Vercel's limit of 300 seconds. The browser then reconnects. */
export const STREAM_MS = 240_000;
const COMMENT_MS = 15_000;
/** Of events in one request to the database. */
const BATCH = 200;
/** How long the browser waits before it reconnects. */
const RECONNECT_MS = 2_000;

type StoredEvent = { seq: number; type: string; data: unknown };
type Batch = { status: RunStatus; idle: boolean; expired: boolean; events: StoredEvent[] };

export type StreamOptions = {
  /** The browser is gone. */
  signal: AbortSignal;
  /** Starts the next part of the run, which must end its last step within this time. Called at most once a second. */
  advance: (segmentMs: number) => void;
  /** For tests. */
  streamMs?: number;
};

/**
 * The run's progress as server-sent events: everything after `lastEventId`, then whatever is added, until the run ends or
 * pauses. The stream only reads, so any number of viewers see the same. Replies 204 when nothing is left to send, which
 * tells the browser not to come back, and 429 when too many streams are open.
 */
export async function runEvents(
  { workspaceId }: { workspaceId: string }, runId: string, lastEventId: string | null, options: StreamOptions,
): Promise<Response> {
  if (!isRunId(runId)) throw runNotFound();
  const after = eventNumber(lastEventId);
  const run = { workspaceId, runId };
  const first = await read(run, after);
  if (!first) throw runNotFound();
  if (first.events.length === 0 && !isActive(first.status)) return new Response(null, { status: 204 });

  const place = await takePlace(run);
  const closed = new AbortController();
  const signal = AbortSignal.any([options.signal, closed.signal]);
  // Every end of the stream aborts this signal, also one that nobody is reading any more.
  signal.addEventListener("abort", () => void place.release(), { once: true });
  if (signal.aborted) void place.release();
  const parts = follow(run, after, first, place, { ...options, signal });
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await parts.next();
        if (!done) return controller.enqueue(encoder.encode(value));
        controller.close();
        closed.abort();
      } catch (error) {
        if (signal.aborted) return;
        // Nothing is lost: the browser reconnects and continues after the last event it has.
        console.error(JSON.stringify({ level: "error", event: "run_stream_failed", error: describe(error) }));
        controller.close();
        closed.abort();
      }
    },
    cancel: () => closed.abort(),
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      // no-transform: compression would hold events back.
      "cache-control": "private, no-store, no-transform",
      "x-accel-buffering": "no",
    },
  });
}

async function* follow(run: RunRef, after: number, batch: Batch | null, place: Place, options: StreamOptions): AsyncGenerator<string> {
  const { signal, advance, streamMs = STREAM_MS } = options;
  const started = performance.now();
  let spoke = started;
  let kept = started;
  yield `retry: ${RECONNECT_MS}\n\n`;
  while (batch && !batch.expired) {
    if (batch.events.length) {
      after = batch.events.at(-1)!.seq;
      spoke = performance.now();
      yield batch.events.map(({ seq, type, data }) => `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`).join("");
    } else if (performance.now() - spoke >= COMMENT_MS) {
      spoke = performance.now();
      yield ": still here\n\n";
    }
    const left = streamMs - (performance.now() - started);
    if (signal.aborted || left <= 0) return;
    if (batch.events.length < BATCH) {
      // The status and its event are saved together, so everything has been sent by now.
      if (!isActive(batch.status)) return;
      if (batch.idle) advance(Math.min(SEGMENT_MS, left));
      await sleep(Math.min(POLL_MS, left), undefined, { signal }).catch(() => {});
      if (signal.aborted) return;
    }
    if (performance.now() - kept >= KEEP_MS) {
      // Without its place the stream ends. The browser comes back and is counted again.
      if (!(await place.keep())) return;
      kept = performance.now();
    }
    batch = await read(run, after);
  }
}

const isActive = (status: RunStatus) => status === "queued" || status === "running";

function eventNumber(value: string | null): number {
  if (!value) return 0;
  if (!/^\d{1,9}$/.test(value)) {
    const message = "Last-Event-ID must be the number of an event.";
    throw new ProblemError("validation", message, { errors: [{ field: "Last-Event-ID", message }] });
  }
  return Number(value);
}

/** One statement, so that the status belongs to the events. Null when the run is not in this workspace. */
async function read({ workspaceId, runId }: RunRef, after: number): Promise<Batch | null> {
  const { rows } = await pool().query(
    `select r.status, coalesce(r.lease_until <= clock_timestamp(), true) as idle,
            coalesce(w.expires_at <= clock_timestamp(), false) as expired,
            (select coalesce(jsonb_agg(jsonb_build_object('seq', e.seq, 'type', e.type, 'data', e.data) order by e.seq), '[]')
             from (select e.seq, e.type, e.data from public.run_events e
                   where e.run_id = r.id and e.workspace_id = $1 and e.seq > $3 order by e.seq limit ${BATCH}) e) as events
     from public.runs r join public.workspaces w on w.id = r.workspace_id
     where r.workspace_id = $1 and r.id = $2`,
    [workspaceId, runId, after],
  );
  return rows[0] ?? null;
}
