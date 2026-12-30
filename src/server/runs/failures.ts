import "server-only";
import type { AgentError } from "@/server/agent/investigate";
import type { ChatFailure } from "@/server/ai/chat";

export type FailureCode = `provider_${ChatFailure}` | AgentError["code"] | "abandoned" | "internal";

/** What people read when a run failed. */
const FAILURES: Record<FailureCode, string> = {
  provider_rate_limited: "The AI provider refused more requests for now. Try again in a few minutes.",
  provider_overloaded: "The AI provider is overloaded. Try again in a few minutes.",
  provider_timeout: "The AI provider did not answer in time. Try again in a few minutes.",
  provider_network: "The AI provider could not be reached. Try again in a few minutes.",
  provider_invalid_reply: "The AI provider's answer could not be used. Try again.",
  provider_refused: "The AI provider refused this request.",
  provider_no_key: "The AI provider is not set up.",
  run_not_found: "The incident of this investigation no longer exists.",
  ai_not_allowed: "AI use is off for this project, so this run was stopped.",
  guest_runs_disabled: "Live runs were turned off for guests before this one had ended.",
  // Set by private.close_if_abandoned(), with the same words.
  abandoned: "This investigation made no progress for 24 hours, so it was ended. What it had collected is kept.",
  internal: "Something went wrong in OpsPilot. Try again.",
};

/** Not the guest's fault, so the run is not held against their workspace. */
const GIVEN_BACK: readonly string[] = [
  "provider_rate_limited", "provider_overloaded", "provider_timeout", "provider_network", "provider_invalid_reply", "provider_no_key",
  "guest_runs_disabled",
] satisfies FailureCode[];

export const isGivenBack = (code: FailureCode) => GIVEN_BACK.includes(code);

export type Failure = { code: string; message: string };

export function describeFailure(code: string | null): Failure | null {
  if (code === null) return null;
  return { code, message: Object.hasOwn(FAILURES, code) ? FAILURES[code as FailureCode] : FAILURES.internal };
}
