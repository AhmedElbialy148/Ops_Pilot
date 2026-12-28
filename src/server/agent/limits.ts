import "server-only";
import type { BaseMessage } from "@langchain/core/messages";
import { MAX_OUTPUT_TOKENS, type ChatReply, type JsonSchema, type Spent } from "@/server/ai/chat";
import type { Usage } from "./store";

/** Per run (QA-04). Attempts that failed count too. */
export const MAX_CALLS = 12;
export const MAX_TOKENS = 150_000;

/** Kept back while collecting, so that what was found can still be analysed, or the question answered, and corrected once. */
const ANALYSIS_CALLS = 2;
const ANALYSIS_TOKENS = 64_000;
/** Of evidence in one analysis, about 20,000 tokens. */
export const MAX_ANALYSIS_BYTES = 40_000;
/** Of everything that one question is answered from: findings, earlier answers and evidence. Also about 20,000 tokens. */
export const MAX_CONTEXT_BYTES = 40_000;

export const NO_USAGE: Usage = { calls: 0, tokens: 0, input: 0, output: 0, callsWithoutUsage: 0 };

/** On the high side: English text has about four bytes for each token, but numbers and IDs only two. */
export const estimate = (value: unknown): number =>
  Math.ceil(Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value)) / 2);

const estimateMessage = (message: BaseMessage) =>
  estimate(message.content) + ("tool_calls" in message ? estimate(message.tool_calls ?? []) : 0);

export const estimatePrompt = (messages: BaseMessage[], extra: JsonSchema | object) =>
  messages.reduce((sum, message) => sum + estimateMessage(message), 0) + estimate(extra);

/** How many more calls may be made with this prompt, should all but the last one fail. Zero means stop. */
export function callsLeft(usage: Usage, promptTokens: number, phase: "collect" | "analyse"): number {
  const kept = phase === "collect" ? { calls: ANALYSIS_CALLS, tokens: ANALYSIS_TOKENS } : { calls: 0, tokens: 0 };
  const tokens = MAX_TOKENS - kept.tokens - usage.tokens - MAX_OUTPUT_TOKENS;
  return Math.max(0, Math.min(MAX_CALLS - kept.calls - usage.calls, Math.floor(tokens / promptTokens)));
}

/** Adds what one step spent, failed attempts included. `reply` is null when all of them failed. */
export function addUsage(usage: Usage, { calls, reported }: Spent, promptTokens: number, reply: ChatReply | null): Usage {
  const input = reported.reduce((sum, one) => sum + one.input, 0);
  const output = reported.reduce((sum, one) => sum + one.output, 0);
  const unreported = calls - reported.length;
  return {
    calls: usage.calls + calls,
    tokens: usage.tokens + input + output + unreported * promptTokens + (reply && !reply.usage ? estimateMessage(reply.message) : 0),
    input: usage.input + input,
    output: usage.output + output,
    callsWithoutUsage: usage.callsWithoutUsage + unreported,
  };
}
