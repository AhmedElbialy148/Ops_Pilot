"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LoadedRun, RunEvent, RunResult } from "@/server/evidence/workbench";
import type { RunStatus } from "@/server/runs/run";
import { mergeEvents, readProgress } from "./progress";

const EVENT_TYPES = [
  "step_started", "step_finished", "tool_started", "tool_finished", "tool_denied", "warning", "finding", "run_status",
];
/** After a refused stream, doubled each time. The server's limit on open streams asks for 30 seconds at most. */
const RETRY_MS = 3_000;
const MAX_RETRY_MS = 30_000;

export const isActive = (status: RunStatus) => status === "queued" || status === "running";

type Read = { result: RunResult | null; ended?: undefined } | { ended: string };

/** The run itself, not its events. The result is null while the run is active. */
async function readRun(id: string): Promise<Read> {
  const reply = await fetch(`/api/runs/${id}`, { signal: AbortSignal.timeout(15_000) });
  const body = await reply.json();
  if (reply.status === 401 || reply.status === 404) return { ended: body.detail };
  if (!reply.ok) throw new Error(`Status ${reply.status}`);
  return { result: isActive(body.status) ? null : body };
}

/**
 * Follows one run: what the server had stored when the page loaded, then the event stream until the run ends or pauses.
 * The stream begins with the first event again, which is why events go by their number.
 */
export function useRun(loaded: LoadedRun) {
  const { id, kind } = loaded;
  const [live, setLive] = useState<RunEvent[]>([]);
  const [fetched, setFetched] = useState<RunResult | null>(null);
  /** "refused": the server answers, but gives no stream, such as when too many pages are open. */
  const [lost, setLost] = useState<"connection" | "refused" | null>(null);
  const refusals = useRef(0);
  /** Why nothing more can be shown, such as an expired demo. */
  const [ended, setEnded] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const progress = useMemo(() => readProgress(mergeEvents(loaded.events, live), kind), [loaded.events, live, kind]);
  const result = loaded.result ?? fetched;
  const status = result?.status ?? progress.status ?? loaded.status;
  const listening = isActive(status) && ended === null;

  /** Keeps the result. False while the run is active, so more will arrive. */
  const keep = useCallback((read: Read): boolean => {
    if (read.ended !== undefined) setEnded(read.ended);
    else if (read.result) setFetched(read.result);
    return read.ended !== undefined || read.result !== null;
  }, []);

  useEffect(() => {
    if (!listening) return;
    const source = new EventSource(`/api/runs/${id}/events`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let left = false;
    const again = (why: "connection" | "refused") => {
      if (left) return;
      setLost(why);
      timer = setTimeout(() => setAttempt((count) => count + 1), Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** refusals.current++));
    };
    source.onopen = () => {
      refusals.current = 0;
      setLost(null);
    };
    source.onerror = () => {
      // The browser reconnects by itself, except after a reply that is not a stream: nothing left, or refused.
      if (source.readyState !== EventSource.CLOSED) return setLost("connection");
      // The run itself is still readable, so its end is noticed without a stream.
      readRun(id).then((read) => keep(read) || again("refused")).catch(() => again("connection"));
    };
    for (const type of EVENT_TYPES) {
      source.addEventListener(type, ({ lastEventId, data }: MessageEvent<string>) => {
        const event = { seq: Number(lastEventId), type, data: JSON.parse(data) };
        setLive((events) => mergeEvents(events, [event]));
      });
    }
    return () => {
      left = true;
      clearTimeout(timer);
      source.close();
    };
  }, [id, listening, attempt, keep]);

  // The events hold only the outline of a finding, so the whole result is read once at the end.
  const missing = !isActive(status) && !result && ended === null && !unread;
  useEffect(() => {
    if (missing) readRun(id).then(keep).catch(() => setUnread(true));
  }, [id, missing, keep]);

  return {
    progress, result, status, ended,
    /** What to say while no events arrive. */
    waiting: !listening || !lost ? null
      : lost === "refused" ? "Live progress is paused. Reconnecting…"
      : "Connection lost. Reconnecting…",
    /** The run is over, but its result could not be read. */
    unread: unread && !result && ended === null,
    readAgain: () => setUnread(false),
    refresh: () => readRun(id).then(keep),
  };
}
