import "server-only";
import { ChatGoogle } from "@langchain/google";
import type { AIMessage, BaseMessage } from "@langchain/core/messages";
import { recordedChat } from "./recorded-chat";

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
/** Includes any hidden reasoning, which providers count as output. */
export const MAX_OUTPUT_TOKENS = 8_192;

/** Three attempts and both pauses take at most 52 seconds, so that a step stays under 60. */
export type Timing = { attemptMs: number; pausesMs: readonly number[] };
export const TIMING: Timing = { attemptMs: 16_000, pausesMs: [1_000, 3_000] };

/** A JSON Schema object. */
export type JsonSchema = Record<string, unknown>;

export type ChatRequest = {
  messages: BaseMessage[];
  tools?: { name: string; description: string; parameters: JsonSchema }[];
  /** The reply must call a tool. */
  mustUseTool?: boolean;
  /** An empty reply that ended normally means that the model has nothing to add. */
  mayBeEmpty?: boolean;
  /** The reply must be JSON of this shape. Providers do not guarantee it, so check it. */
  output?: JsonSchema;
  signal: AbortSignal;
};

export type TokenCount = { input: number; output: number };
/** `usage` is null when the provider did not report it. */
export type ChatReply = { message: AIMessage; usage: TokenCount | null };
/** Every attempt counts. `reported` holds the token counts of those for which the provider gave one. */
export type Spent = { calls: number; reported: TokenCount[] };

export interface ChatModel {
  ask(request: ChatRequest): Promise<ChatReply>;
}

export type ChatFailure = "rate_limited" | "overloaded" | "timeout" | "network" | "invalid_reply" | "refused" | "no_key";

/** The model gave no usable reply. Never holds the provider's own text. */
export class ChatError extends Error implements Spent {
  override name = "ChatError";
  constructor(readonly code: ChatFailure, readonly calls = 0, readonly reported: TokenCount[] = []) {
    super(`No reply from the model: ${code}`);
  }
}

const RETRY: readonly ChatFailure[] = ["rate_limited", "overloaded", "timeout", "network", "invalid_reply"];

export function chatModel(): ChatModel {
  if (process.env.AI_MODE === "recorded") return recordedChat;
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new ChatError("no_key");
  return gemini(apiKey, process.env.AI_MODEL || DEFAULT_MODEL);
}

function gemini(apiKey: string, model: string): ChatModel {
  // Retries happen in askModel(), where they are counted.
  const google = new ChatGoogle({ apiKey, model, temperature: 0, maxOutputTokens: MAX_OUTPUT_TOKENS, maxRetries: 0 });
  return {
    async ask({ messages, tools, mustUseTool, output, signal }) {
      const message: AIMessage = await google.invoke(messages, {
        signal,
        ...(tools && {
          tools: tools.map((tool) => ({ type: "function" as const, function: tool })),
          tool_choice: mustUseTool ? "any" : "auto",
        }),
        ...(output && { responseSchema: output }),
      });
      const used = message.usage_metadata;
      return {
        message: withoutReasoning(message),
        // The library reports missing usage as zero.
        usage: used?.total_tokens ? { input: used.input_tokens, output: used.total_tokens - used.input_tokens } : null,
      };
    },
  };
}

/** Reasoning is not requested. If some arrives anyway, it must not be saved with the run. */
function withoutReasoning(message: AIMessage): AIMessage {
  if (Array.isArray(message.content)) {
    message.content = message.content.filter(
      (block) => !["reasoning", "thinking"].includes(block.type) && !("thought" in block && block.thought === true),
    );
  }
  return message;
}

/** Finish reasons for content that the provider does not allow. Asking again would only repeat it. */
const BLOCKED: readonly unknown[] = ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION"];

/**
 * What is wrong with a reply, or null when it holds what was asked for. A provider can answer with status 200 and nothing
 * in it, or with a part. That must never look like a model that had nothing to say.
 */
function problemOf(
  { message }: ChatReply, { output, mustUseTool, mayBeEmpty }: Omit<ChatRequest, "signal">,
): Extract<ChatFailure, "invalid_reply" | "refused"> | null {
  const hasText = message.text.trim() !== "";
  const hasCalls = Boolean(message.tool_calls?.length);
  const reason: unknown = message.response_metadata?.finish_reason;
  const finished = reason === undefined || reason === "STOP"
    // JSON that was cut off is refused later, with a chance to correct it.
    || (reason === "MAX_TOKENS" && output !== undefined);
  if (finished && (output ? hasText : hasCalls || (hasText && !mustUseTool))) return null;
  if (mayBeEmpty && reason === "STOP" && !hasText && !hasCalls) return null;
  console.warn(JSON.stringify({
    level: "warn", event: "chat_reply_unusable", hasText, hasCalls,
    reason: typeof reason === "string" && /^[A-Z_]{1,40}$/.test(reason) ? reason : "unknown",
  }));
  return BLOCKED.includes(reason) ? "refused" : "invalid_reply";
}

/**
 * Asks up to three times while the provider is overloaded, silent or gives no usable reply. `attempts` can lower that.
 * Fails with a ChatError, or with the reason of `signal` when the caller stops it. `requireAi` is asked before each repeat,
 * because AI use can be turned off during a pause.
 */
export async function askModel(
  model: ChatModel,
  request: Omit<ChatRequest, "signal">,
  { attempts, signal, requireAi, timing = TIMING }: { attempts: number; signal?: AbortSignal; requireAi?: () => Promise<void>; timing?: Timing },
): Promise<ChatReply & Spent> {
  const reported: TokenCount[] = [];
  for (let calls = 1; ; calls++) {
    signal?.throwIfAborted();
    if (calls > 1) await requireAi?.();
    const limit = AbortSignal.any([AbortSignal.timeout(timing.attemptMs), ...(signal ? [signal] : [])]);
    let code: ChatFailure | null;
    try {
      const reply = await orAborted(model.ask({ ...request, signal: limit }), limit);
      if (reply.usage) reported.push(reply.usage);
      code = problemOf(reply, request);
      if (!code) return { ...reply, calls, reported };
    } catch (error) {
      signal?.throwIfAborted();
      code = limit.aborted ? "timeout" : failureOf(error);
      if (!code) throw error;
    }
    const pause = timing.pausesMs[calls - 1];
    if (!RETRY.includes(code) || calls >= attempts || pause === undefined) throw new ChatError(code, calls, reported);
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

/** Does not rely on the library to stop in time. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    work.then(resolve, reject);
  });
}

/** Null for a mistake in our own code, which must not look like a provider problem. */
function failureOf(error: unknown): ChatFailure | null {
  if (error instanceof ChatError) return error.code;
  if (!(error instanceof Error)) return null;
  const { statusCode } = error as { statusCode?: unknown };
  if (typeof statusCode === "number") {
    if (statusCode === 429) return "rate_limited";
    return statusCode >= 500 || statusCode === 408 ? "overloaded" : "refused";
  }
  if (error.name === "NoCandidatesError" || error instanceof SyntaxError) return "invalid_reply";
  if (error.name === "PromptBlockedError") return "refused";
  // What fetch() throws when it cannot connect.
  return error instanceof TypeError && error.message === "fetch failed" ? "network" : null;
}
