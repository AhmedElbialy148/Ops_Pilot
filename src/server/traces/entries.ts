import "server-only";
import type { CallStatus } from "@/server/agent/store";
import { maskJson, maskText } from "@/server/intake/mask";
import { describeFailure } from "@/server/runs/failures";
import type { RunStatus } from "@/server/runs/run";

/** One line of the trace. Its text comes from models and apps: show it, never interpret it. */
export type TraceEntry = { at: string } & (
  /** The summary is null while the step is not finished. */
  | { kind: "step"; step: string; durationMs: number | null; summary: string | null }
  | ToolEntry
  | { kind: "warning"; message: string }
  | { kind: "finding"; title: string }
  | { kind: "status"; status: RunStatus; failure: string | null }
);

type ToolEntry = {
  kind: "tool";
  tool: string;
  attempt: number;
  /** Null while the call has not ended. */
  status: CallStatus | null;
  /** As JSON. Null until the call is saved. */
  arguments: string | null;
  /** Null for a denied call, which never ran. */
  durationMs: number | null;
  result: string | null;
  /** Why the call was denied. */
  reason: string | null;
};

export type StoredEvent = { key: string; type: string; data: Record<string, unknown>; at: string };
export type StoredCall = {
  callKey: string; attempt: number; tool: string; arguments: unknown; status: CallStatus; summary: string; durationMs: number;
  at: string;
};

/** Masked when it was saved too. This is the second barrier. */
const text = (value: unknown) => maskText(String(value ?? ""));

/**
 * One entry for each step, tool attempt, warning, finding and change of status. `events` come in the order of their
 * numbers, and an entry has the place of its first event. Times are ISO texts in UTC.
 */
export function traceEntries(events: StoredEvent[], calls: StoredCall[]): TraceEntry[] {
  // The event keys of graph.ts, without what tells a start from an end.
  const unseen = new Map(calls.map((call) => [`tool:${call.callKey}:${call.status === "denied" ? "denied" : call.attempt}`, call]));
  const entries = new Map<string, TraceEntry>();
  for (const { key, type, data, at } of events) {
    const id = key.replace(/:(?:started|finished)$/, "");
    switch (type) {
      case "step_started":
        entries.set(id, { kind: "step", at, step: text(data.step), durationMs: null, summary: null });
        break;
      case "step_finished": {
        const started = entries.get(id)?.at ?? at;
        // Replaces the entry in its place.
        entries.set(id, {
          kind: "step", at: started, step: text(data.step), durationMs: Date.parse(at) - Date.parse(started), summary: text(data.summary),
        });
        break;
      }
      // Nothing is needed from tool_finished: the call was saved before it, with all that it says and the arguments.
      case "tool_started":
      case "tool_denied": {
        const call = unseen.get(id);
        unseen.delete(id);
        entries.set(id, call ? toolEntry(call, at) : {
          kind: "tool", at, tool: text(data.tool), attempt: Number(data.attempt ?? 1), status: null, arguments: null,
          durationMs: null, result: null, reason: null,
        });
        break;
      }
      case "warning":
        entries.set(id, { kind: "warning", at, message: text(data.message) });
        break;
      case "finding":
        entries.set(id, { kind: "finding", at, title: text(data.title) });
        break;
      case "run_status": {
        const { code } = (data.failure ?? {}) as { code?: string };
        entries.set(id, { kind: "status", at, status: data.status as RunStatus, failure: describeFailure(code ?? null)?.message ?? null });
        break;
      }
    }
  }
  const list = [...entries.values()];
  // A run can end between saving a denied call and its event.
  for (const call of unseen.values()) {
    const next = list.findIndex((entry) => entry.at > call.at);
    list.splice(next < 0 ? list.length : next, 0, toolEntry(call, call.at));
  }
  return list;
}

function toolEntry(call: StoredCall, at: string): ToolEntry & { at: string } {
  const denied = call.status === "denied";
  return {
    kind: "tool", at, tool: text(call.tool), attempt: call.attempt, status: call.status,
    // Twice, because maskJson() leaves the names inside an object as they are.
    arguments: text(JSON.stringify(maskJson(call.arguments))),
    durationMs: denied ? null : call.durationMs,
    result: denied ? null : text(call.summary),
    reason: denied ? text(call.summary) : null,
  };
}
