import "server-only";
import { randomUUID } from "node:crypto";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { Annotation, messagesStateReducer } from "@langchain/langgraph";
import { askModel, ChatError, type ChatModel, type Timing } from "@/server/ai/chat";
import { maskJson, maskText } from "@/server/intake/mask";
import type { Emit, Notice } from "./events";
import { addUsage, callsLeft, estimatePrompt, NO_USAGE } from "./limits";
import { describeCall } from "./prompts";
import type { Call, NewCall, Store, Usage } from "./store";
import { clean, cleanJson } from "./text";
import { describeTool, TOOL_NAMES, type Toolbox, type ToolName, type ToolResult, type ToolScope } from "./tools";

// The part that investigations and questions share: how steps are reported, and how evidence is collected.

/** Steps that send something to the AI provider. A runbook search sends its query, to compare it by meaning. */
const USES_AI: readonly string[] = ["collect", "use_tools", "analyse", "answer", "propose_ticket"];
const CALLS_PER_TURN = 4;
const TOOL_ATTEMPTS = 2;
/** With four calls and two attempts each, a step stays under 60 seconds. */
const TOOL_MS = 6_000;

export type AgentDeps = {
  scope: ToolScope;
  /** For the text of a ticket. */
  incident: { number: number; title: string };
  store: Store;
  tools: Toolbox;
  model: ChatModel;
  emit: Emit;
  /** Fails when the run may not use the AI provider any more. Asked before each step in USES_AI, and before each further request in it. */
  requireAi: () => Promise<void>;
  signal?: AbortSignal;
  /** The first attempt of this tool's first call fails, so that visitors can watch the retry. */
  simulateFailure?: ToolName;
  timing?: Timing;
};

/** The first part of each graph's state. */
export const collectingState = {
  /** Of the collecting phase. What follows reads the saved evidence instead. */
  messages: Annotation<BaseMessage[]>({ reducer: messagesStateReducer, default: () => [] }),
  /** Marks quoted text. Random, so that no log can contain it. */
  fence: Annotation<string>,
  /** Steps finished. Makes the keys of progress events. */
  steps: Annotation<number>,
  /** Turns of the collecting phase. Makes the keys of tool calls. */
  turns: Annotation<number>,
  usage: Annotation<Usage>,
  /** Tools that failed twice. They are not offered again. */
  unavailable: Annotation<ToolName[]>,
  partial: Annotation<boolean>,
  notices: Annotation<Notice[]>,
};
export type CollectingState = {
  messages: BaseMessage[]; fence: string; steps: number; turns: number; usage: Usage; unavailable: ToolName[]; partial: boolean;
  notices: Notice[];
};

export const newFence = () => randomUUID().replaceAll("-", "").slice(0, 16);

export const startCollecting = (fence: string, text: string): CollectingState => ({
  messages: [new HumanMessage({ id: "brief", content: text })],
  fence, steps: 0, turns: 0, usage: NO_USAGE, unavailable: [], partial: false, notices: [],
});

export const LIMIT_NOTICE: Notice = {
  code: "limit_reached",
  message: "The investigation reached its limit for AI use. The result is based on the evidence gathered until then.",
};

const ENDED_NOTICE: Notice = {
  code: "collecting_ended",
  message: "The AI stopped answering while it collected evidence. The result is based on what was there until then.",
};

/** The same notice is worth showing only once. */
export const withNotice = (notices: Notice[], ...added: Notice[]) =>
  added.reduce((list, notice) => (list.some((one) => one.message === notice.message) ? list : [...list, notice]), notices);

export type StepResult<State> = { update: Partial<State>; summary: string };

type Options = {
  prompt: (fence: string) => string;
  /** The first turn has to search. */
  mustSearch: boolean;
};

/**
 * Each step may run again after a server stops, so it saves only through Store and Emit, which ignore repeats, and makes
 * at most one request to the model.
 */
export function collectingSteps(deps: AgentDeps, { prompt: instructions, mustSearch }: Options) {
  const { store, emit } = deps;

  /** Reports the step, and any notice it adds. */
  const step = <State extends CollectingState>(name: string, work: (state: State) => Promise<StepResult<State>>) => async (state: State) => {
    if (USES_AI.includes(name)) await deps.requireAi();
    const key = `step:${state.steps + 1}`;
    await emit({ key: `${key}:started`, type: "step_started", data: { step: name } });
    const { update, summary } = await work(state);
    for (const [index, notice] of (update.notices ?? []).entries()) {
      if (index >= state.notices.length) await emit({ key: `notice:${index + 1}`, type: "warning", data: notice });
    }
    // Last, and always: if another server took over, this fails and the state of this step is not saved.
    await emit({ key: `${key}:finished`, type: "step_finished", data: { step: name, summary } });
    return { ...update, steps: state.steps + 1 } as Partial<State>;
  };

  async function collect(state: CollectingState): Promise<StepResult<CollectingState>> {
    const tools = offered(state).map((name) => describeTool(deps.tools, name));
    const messages = [new SystemMessage(instructions(state.fence)), ...state.messages];
    const prompt = estimatePrompt(messages, tools);
    const attempts = tools.length ? callsLeft(state.usage, prompt, "collect") : 0;
    if (attempts === 0) {
      return tools.length
        ? { update: { partial: true, notices: withNotice(state.notices, LIMIT_NOTICE) }, summary: "Stopped at the limit." }
        : { update: {}, summary: "No tool is available any more." };
    }
    // With something to work from, a model that says nothing more does not cost the run. A question has the earlier evidence.
    const mayEnd = hasSearched(state) || (!mustSearch && (await store.evidence()).length > 0);
    const request = { messages, tools, mustUseTool: mustSearch && state.turns === 0, mayBeEmpty: mayEnd };
    let reply;
    try {
      reply = await askModel(deps.model, request, { ...deps, attempts });
    } catch (error) {
      if (!mayEnd || !(error instanceof ChatError) || error.code !== "invalid_reply") throw error;
      return {
        update: { usage: addUsage(state.usage, error, prompt, null), partial: true, notices: withNotice(state.notices, ENDED_NOTICE) },
        summary: "Ended early, without a usable answer from the AI.",
      };
    }
    const message = identified(reply.message, state.turns + 1, state.messages);
    const count = message.tool_calls?.length ?? 0;
    return {
      update: { messages: [message], turns: state.turns + 1, usage: addUsage(state.usage, reply, prompt, reply) },
      summary: count ? `Asked for ${count} ${count === 1 ? "search" : "searches"}.`
        : mustSearch && !hasSearched(state) ? "Ended without evidence."
        : "Has enough evidence.",
    };
  }

  const offered = (state: CollectingState) => TOOL_NAMES.filter((name) => !state.unavailable.includes(name));

  async function useTools(state: CollectingState): Promise<StepResult<CollectingState>> {
    const { tool_calls = [] } = state.messages.at(-1) as AIMessage;
    const messages: ToolMessage[] = [];
    let { unavailable, notices, partial } = state;
    let found = 0;
    let denied = 0;
    for (const [index, asked] of tool_calls.entries()) {
      const callKey = `${state.turns}.${index + 1}`;
      const allowed = offered({ ...state, unavailable });
      const call = await answerCall(callKey, asked, index < CALLS_PER_TURN ? allowed : null, isFirst(state, index));
      if (call.status === "failed") {
        const name = call.tool as ToolName;
        unavailable = [...unavailable, name];
        partial = true;
        notices = withNotice(notices, {
          code: "tool_failed", message: `Partial evidence: ${name} failed twice, so its results are missing.`,
        });
      }
      found += call.evidence.length;
      if (call.status === "denied") denied += 1;
      messages.push(new ToolMessage({
        id: `tool:${callKey}`, tool_call_id: asked.id!, name: call.tool, content: describeCall(state.fence, call),
        status: call.status === "ok" ? "success" : "error",
        // Not sent to the model.
        artifact: call.evidence.map((item) => item.label),
      }));
    }
    return {
      update: { messages, unavailable, partial, notices },
      summary: `Found ${found} ${found === 1 ? "item" : "items"}.${denied ? ` Refused ${denied} ${denied === 1 ? "request" : "requests"}.` : ""}`,
    };
  }

  /** Decides whether a call may run, runs it, and records what happened. `allowed` is null when the turn is full. */
  async function answerCall(
    callKey: string, asked: { name: string; args: unknown }, allowed: ToolName[] | null, first: boolean,
  ): Promise<Call> {
    const tool = clean(maskText(String(asked.name || "unnamed")), 100);
    const base = { callKey, tool, arguments: cleanJson(maskJson(asked.args ?? {}), 2_000) };
    const deny = async (reason: string) => {
      const call = await store.saveCall({ ...base, attempt: 1, status: "denied", summary: reason, durationMs: 0 });
      await emit({ key: `tool:${callKey}:denied`, type: "tool_denied", data: { tool: call.tool, reason: call.summary } });
      return call;
    };

    if (!allowed) return deny(`Refused: at most ${CALLS_PER_TURN} searches in one turn.`);
    // The list of names, not a lookup: "constructor" exists on every object.
    const name = allowed.find((one) => one === asked.name);
    if (!name) {
      return deny(TOOL_NAMES.some((one) => one === asked.name)
        ? "Refused: this tool failed twice and is not available any more."
        : "Refused: there is no such tool.");
    }
    const input = deps.tools[name].arguments.safeParse(asked.args ?? {});
    if (!input.success) return deny("Refused: these arguments are not accepted. Use only the described ones.");

    const saved = await store.attempts(callKey);
    for (let attempt = 1; ; attempt++) {
      // The step has asked already, but the searches before this one took time.
      await deps.requireAi();
      const event = `tool:${callKey}:${attempt}`;
      await emit({ key: `${event}:started`, type: "tool_started", data: { tool: name, attempt } });
      // A repeated step uses what was saved. Searching again could find something else under the same label.
      const call = saved.find((one) => one.attempt === attempt) ??
        (await attemptCall({ ...base, attempt }, name, input.data, first && attempt === 1 && name === deps.simulateFailure));
      await emit({
        key: `${event}:finished`, type: "tool_finished",
        data: {
          tool: name, attempt, status: call.status, durationMs: call.durationMs, summary: call.summary,
          evidenceIds: call.evidence.map((item) => item.id),
        },
      });
      if (call.status === "ok" || attempt >= TOOL_ATTEMPTS) return call;
    }
  }

  async function attemptCall(
    call: Pick<NewCall, "callKey" | "attempt" | "tool" | "arguments">, name: ToolName, input: unknown, fail: boolean,
  ) {
    const started = performance.now();
    let result: ToolResult | null = null;
    // Only the search itself: a failure to save must stop the run, not look like a broken tool.
    if (!fail) {
      try {
        result = await withinTime(deps.tools[name].run(deps.scope, input as never));
      } catch (error) {
        console.warn(JSON.stringify({
          level: "warn", event: "agent_tool_failed", tool: name, reason: error instanceof Error ? error.name : "unknown",
        }));
      }
    }
    const durationMs = Math.round(performance.now() - started);
    return result
      ? store.saveCall({ ...call, status: "ok", summary: result.summary, durationMs }, result.items)
      : store.saveCall({ ...call, status: "failed", summary: "The search failed. Continue without it.", durationMs });
  }

  return { step, collect, useTools };
}

/** After a limit, the last message is the brief or a tool's answer. */
export function wantsTools({ messages }: Pick<CollectingState, "messages">): boolean {
  const last = messages.at(-1);
  return AIMessage.isInstance(last) && Boolean(last.tool_calls?.length);
}

/** Whether any search worked, also one that found nothing. */
export const hasSearched = ({ messages }: Pick<CollectingState, "messages">): boolean =>
  messages.some((message) => ToolMessage.isInstance(message) && message.status === "success");

/** Whether the call at `index` of the latest turn is the first of its tool in this run. */
function isFirst({ messages }: CollectingState, index: number): boolean {
  const names = messages.flatMap((message) => (AIMessage.isInstance(message) ? (message.tool_calls ?? []).map((call) => call.name) : []));
  const before = names.length - ((messages.at(-1) as AIMessage).tool_calls?.length ?? 0) + index;
  return names.indexOf(names[before]!) === before;
}

/** Every tool call needs an ID of its own, or its answer could be matched to another call. */
function identified(message: AIMessage, turn: number, earlier: BaseMessage[]): AIMessage {
  message.id = `turn:${turn}`;
  const taken = new Set(earlier.flatMap((one) => (AIMessage.isInstance(one) ? (one.tool_calls ?? []).map((call) => call.id) : [])));
  for (const [index, call] of (message.tool_calls ?? []).entries()) {
    if (!call.id || taken.has(call.id)) call.id = `call-${turn}-${index + 1}`;
    taken.add(call.id);
  }
  return message;
}

async function withinTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The tool took too long.")), TOOL_MS);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}
