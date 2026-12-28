import type { Tone } from "@/components/ui/badge";
import type { RunItem } from "@/server/traces/list";

type Status = RunItem["status"];

export const RUN_STATUS: Record<Status, { label: string; tone: Tone }> = {
  queued: { label: "Queued", tone: "neutral" },
  running: { label: "Running", tone: "warning" },
  waiting_approval: { label: "Waiting for approval", tone: "warning" },
  completed: { label: "Completed", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

export const isFinished = ({ finishedAt }: Pick<RunItem, "finishedAt">) => finishedAt !== null;

const STEPS: Record<string, string> = {
  collect: "Choose what to search",
  use_tools: "Search",
  analyse: "Analyse the evidence",
  answer: "Answer the question",
  validate_citations: "Check the citations",
  propose_ticket: "Propose a ticket",
  create_ticket: "Create the ticket",
  record_denial: "Go on without a ticket",
  finish: "Finish",
};
export const describeStep = (step: string) => (Object.hasOwn(STEPS, step) ? STEPS[step]! : step);

/** For example 184 ms, 2.4 s or 3 min 5 s. */
export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 59_950) return `${(ms / 1_000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1_000);
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/** How long the whole run took. */
export function describeDuration({ startedAt, finishedAt }: Pick<RunItem, "startedAt" | "finishedAt">): string {
  if (!startedAt) return "Not started";
  return finishedAt ? formatDuration(Date.parse(finishedAt) - Date.parse(startedAt)) : "Not finished";
}

/** A missing count is not zero. */
export const formatCount = (count: number | null) => (count === null ? "not reported" : count.toLocaleString("en-US"));

export function totalTokens({ inputTokens, outputTokens, complete }: RunItem["usage"]) {
  const total = inputTokens === null || outputTokens === null ? null : inputTokens + outputTokens;
  return { total, incomplete: !complete || total === null };
}
