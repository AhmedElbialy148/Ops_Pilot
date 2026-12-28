import type { RunStatus, RunSummary } from "@/server/runs/run";
import type { RunEvent } from "@/server/evidence/workbench";
import { describeTool } from "./words";

/** The stages that people see. The agent repeats some of its steps, so one stage can cover several. */
const STAGES = [
  { name: "Collect evidence", steps: ["collect", "use_tools"] },
  { name: "Analyse", steps: ["analyse"] },
  { name: "Check citations", steps: ["validate_citations"] },
  { name: "Approval", steps: ["propose_ticket", "create_ticket", "record_denial"] },
  { name: "Finish", steps: ["finish"] },
] as const;
const ANSWER_STAGE = { name: "Answer", steps: ["answer"] } as const;

const stagesOf = (kind: RunSummary["kind"]) =>
  kind === "initial" ? STAGES
    : STAGES.filter(({ name }) => name !== "Approval").map((stage) => (stage.name === "Analyse" ? ANSWER_STAGE : stage));

/** "decision": a person has to decide. "skipped": the run went on or ended without it. */
export type StageState = "waiting" | "running" | "decision" | "done" | "skipped" | "stopped";
export type Activity = {
  /** The number of the event that began it. */
  seq: number;
  text: string;
  state: "running" | "ok" | "failed" | "refused" | "stopped";
  durationMs?: number;
};
export type Progress = {
  /** Null before the first status event. */
  status: RunStatus | null;
  stages: { name: string; state: StageState }[];
  /** Index of the stage that is running, or was last. Null before the first step. */
  current: number | null;
  /** Whether the run went on after a person decided. */
  resumed: boolean;
  /** The number of the ticket, once it was created. */
  ticket: number | null;
  activity: Activity[];
  notices: { code: string; message: string }[];
};

/** What the stored events say, and nothing else. Types that are not known here are ignored. */
export function readProgress(events: RunEvent[], kind: RunSummary["kind"] = "initial"): Progress {
  const all = stagesOf(kind);
  let status: RunStatus | null = null;
  let current: number | null = null;
  let proposed = false;
  let resumed = false;
  let ticket: number | null = null;
  const activity: Activity[] = [];
  const notices: Progress["notices"] = [];
  const text = (value: unknown) => (typeof value === "string" ? value : "");

  for (const { seq, type, data } of events) {
    if (type === "run_status") {
      resumed ||= status === "waiting_approval" && data.status === "running";
      status = data.status as RunStatus;
    }
    if (type === "approval_requested") {
      proposed = true;
      activity.push({ seq, text: `Proposed a ticket: ${text(data.title)}`, state: "ok" });
    }
    if (type === "ticket_created") {
      ticket = Number(data.number);
      activity.push({ seq, text: `Created ticket #${ticket}`, state: "ok" });
    }
    if (type === "warning") notices.push({ code: text(data.code), message: text(data.message) });
    if (type === "step_started") {
      const stage = all.findIndex(({ steps }) => (steps as readonly string[]).includes(text(data.step)));
      if (stage >= 0) current = stage;
    }
    if (type === "step_finished" && ["analyse", "answer", "validate_citations"].includes(text(data.step))) {
      activity.push({ seq, text: text(data.summary), state: "ok" });
    }
    if (type === "tool_denied") activity.push({ seq, text: `${text(data.reason)} (${text(data.tool)})`, state: "refused" });
    const again = Number(data.attempt) > 1 ? ", second try" : "";
    if (type === "tool_started") activity.push({ seq, text: `${describeTool(text(data.tool)).doing}${again}`, state: "running" });
    if (type === "tool_finished") {
      const tool = describeTool(text(data.tool));
      const done = data.status === "ok";
      const entry: Activity = {
        // The rest of the summary is advice for the agent.
        seq, text: done ? `${tool.done}${again}: ${text(data.summary).split(". ")[0]!.replace(/\.$/, "")}` : `The ${tool.noun} failed${again && " again"}`,
        state: done ? "ok" : "failed", durationMs: Number(data.durationMs),
      };
      // Searches run one after another, so the one that ends is the one that is running.
      const started = activity.findLastIndex((one) => one.state === "running");
      if (started < 0) activity.push(entry);
      else activity[started] = { ...entry, seq: activity[started]!.seq };
    }
  }

  const over = status !== null && status !== "queued" && status !== "running";
  // The proposal was not answered in time: the run was completed without the steps that follow a decision.
  const unanswered = status === "completed" && proposed && !resumed;
  const stages = all.map(({ name }, index) => {
    const passed = status === "completed" || (current !== null && index < current);
    const state: StageState =
      name === "Approval" && passed && !proposed ? "skipped"
      : unanswered && name === "Approval" ? "stopped"
      : unanswered && name === "Finish" ? "skipped"
      : passed ? "done"
      : index !== current ? "waiting"
      : status === "waiting_approval" ? "decision"
      : over ? "stopped"
      : "running";
    return { name, state };
  });
  if (over) for (const one of activity) if (one.state === "running") one.state = "stopped";
  return { status, stages, current, resumed, ticket, activity, notices };
}

/** Both lists hold stored events, so the same number is the same event. */
export function mergeEvents(stored: RunEvent[], live: RunEvent[]): RunEvent[] {
  const known = new Map([...stored, ...live].map((event) => [event.seq, event]));
  return [...known.values()].sort((a, b) => a.seq - b.seq);
}
