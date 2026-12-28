import "server-only";
import type { CallStatus } from "./store";

/** Something the reader of the result must know. */
export type Notice = {
  code:
    | "tool_failed" | "limit_reached" | "evidence_left_out" | "finding_dropped" | "answer_dropped" | "no_runbook" | "no_findings"
    | "nothing_searched" | "collecting_ended";
  message: string;
};

/** Progress, with the event types of docs/API.md. */
export type AgentEvent = {
  /** The same when a step repeats, so that the event can be stored once. */
  key: string;
} & (
  | { type: "step_started"; data: { step: string } }
  | { type: "step_finished"; data: { step: string; summary: string } }
  | { type: "tool_started"; data: { tool: string; attempt: number } }
  | {
      type: "tool_finished";
      data: { tool: string; attempt: number; status: CallStatus; durationMs: number; summary: string; evidenceIds: string[] };
    }
  | { type: "tool_denied"; data: { tool: string; reason: string } }
  | { type: "warning"; data: Notice }
  | { type: "finding"; data: { id: string; title: string; component: string; causeCategory: string; qualifier: string } }
  // ticket_created is stored by private.create_ticket(), together with the ticket.
  | { type: "approval_requested"; data: { id: string; title: string } }
);

/** Must fail when this server may no longer advance the run. That stops the step before its state is saved. */
export type Emit = (event: AgentEvent) => Promise<void>;
