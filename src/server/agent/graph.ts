import "server-only";
import { randomUUID } from "node:crypto";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import {
  Annotation, END, messagesStateReducer, START, StateGraph, type BaseCheckpointSaver,
} from "@langchain/langgraph";
import { askModel, type ChatModel, type Timing } from "@/server/ai/chat";
import { maskJson, maskText } from "@/server/intake/mask";
import type { Emit, Notice } from "./events";
import { checkFindings, MAX_FINDINGS, outputSchema, type Finding } from "./findings";
import { addUsage, callsLeft, estimatePrompt, NO_USAGE } from "./limits";
import {
  analysePrompt, collectPrompt, correctionPrompt, describeCall, describeComponents, describeEvidence, describeIncident,
  type Brief,
} from "./prompts";
import type { Call, NewCall, PlacedFinding, Store, Usage } from "./store";
import { clean, cleanJson } from "./text";
import { describeTool, TOOL_NAMES, type Toolbox, type ToolName, type ToolResult, type ToolScope } from "./tools";

const CALLS_PER_TURN = 4;
const TOOL_ATTEMPTS = 2;
/** With four calls and two attempts each, a step stays under 60 seconds. */
const TOOL_MS = 6_000;

export type AgentDeps = {
  scope: ToolScope;
  store: Store;
  tools: Toolbox;
  model: ChatModel;
  emit: Emit;
  signal?: AbortSignal;
  /** The first attempt of this tool's first call fails, so that visitors can watch the retry. */
  simulateFailure?: ToolName;
  timing?: Timing;
};

type Rejected = { position: number; draft: string; problems: string[] };

const State = Annotation.Root({
  /** Of the collecting phase. The analysis reads the saved evidence instead. */
  messages: Annotation<BaseMessage[]>({ reducer: messagesStateReducer, default: () => [] }),
  /** Marks quoted text. Random, so that no log can contain it. */
  fence: Annotation<string>,
  brief: Annotation<string>,
  components: Annotation<string[]>,
  /** Steps finished. Makes the keys of progress events. */
  steps: Annotation<number>,
  /** Turns of the collecting phase. Makes the keys of tool calls. */
  turns: Annotation<number>,
  usage: Annotation<Usage>,
  /** Tools that failed twice. They are not offered again. */
  unavailable: Annotation<ToolName[]>,
  partial: Annotation<boolean>,
  notices: Annotation<Notice[]>,
  /** The model's last list of findings, unchecked. Null when it could not be asked. */
  reply: Annotation<string | null>,
  accepted: Annotation<PlacedFinding[]>,
  rejected: Annotation<Rejected[]>,
  corrected: Annotation<boolean>,
});
export type AgentState = typeof State.State;

/** What an investigation starts from. Holds no IDs: those stay in AgentDeps, which the model cannot influence. */
export function startState(brief: Brief, components: string[]): AgentState {
  const fence = randomUUID().replaceAll("-", "").slice(0, 16);
  const text = describeIncident(fence, brief);
  return {
    messages: [new HumanMessage({ id: "brief", content: `${text}\n\nCollect the evidence.` })],
    fence, brief: text, components,
    steps: 0, turns: 0, usage: NO_USAGE, unavailable: [], partial: false, notices: [],
    reply: null, accepted: [], rejected: [], corrected: false,
  };
}

const LIMIT_NOTICE: Notice = {
  code: "limit_reached",
  message: "The investigation reached its limit for AI use. The result is based on the evidence gathered until then.",
};

/** The same notice is worth showing only once. */
const withNotice = (notices: Notice[], ...added: Notice[]) =>
  added.reduce((list, notice) => (list.some((one) => one.message === notice.message) ? list : [...list, notice]), notices);

type StepResult = { update: Partial<AgentState>; summary: string };

/**
 * collect ⇄ use_tools → analyse ⇄ validate_citations → finish. Each step may run again after a server stops, so it
 * saves only through Store and Emit, which ignore repeats, and makes at most one request to the model.
 */
export function investigationGraph(deps: AgentDeps, checkpointer: BaseCheckpointSaver) {
  const { store, emit } = deps;

  /** Reports the step, and any notice it adds. */
  const step = (name: string, work: (state: AgentState) => Promise<StepResult>) => async (state: AgentState) => {
    const key = `step:${state.steps + 1}`;
    await emit({ key: `${key}:started`, type: "step_started", data: { step: name } });
    const { update, summary } = await work(state);
    for (const [index, notice] of (update.notices ?? []).entries()) {
      if (index >= state.notices.length) await emit({ key: `notice:${index + 1}`, type: "warning", data: notice });
    }
    // Last, and always: if another server took over, this fails and the state of this step is not saved.
    await emit({ key: `${key}:finished`, type: "step_finished", data: { step: name, summary } });
    return { ...update, steps: state.steps + 1 };
  };

  async function collect(state: AgentState): Promise<StepResult> {
    const tools = offered(state).map((name) => describeTool(deps.tools, name));
    const messages = [new SystemMessage(collectPrompt(state.fence)), ...state.messages];
    const prompt = estimatePrompt(messages, tools);
    const attempts = tools.length ? callsLeft(state.usage, prompt, "collect") : 0;
    if (attempts === 0) {
      return tools.length
        ? { update: { partial: true, notices: withNotice(state.notices, LIMIT_NOTICE) }, summary: "Stopped at the limit." }
        : { update: {}, summary: "No tool is available any more." };
    }
    const reply = await askModel(deps.model, { messages, tools, mustUseTool: state.turns === 0 }, { ...deps, attempts });
    const message = identified(reply.message, state.turns + 1, state.messages);
    const count = message.tool_calls?.length ?? 0;
    return {
      update: { messages: [message], turns: state.turns + 1, usage: addUsage(state.usage, reply, prompt) },
      summary: count ? `Asked for ${count} ${count === 1 ? "search" : "searches"}.` : "Has enough evidence.",
    };
  }

  const offered = (state: AgentState) => TOOL_NAMES.filter((name) => !state.unavailable.includes(name));

  async function useTools(state: AgentState): Promise<StepResult> {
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

  async function analyse(state: AgentState): Promise<StepResult> {
    const evidence = await store.evidence();
    if (evidence.length === 0) return { update: { reply: null }, summary: "There is no evidence to analyse." };
    const { text, leftOut } = describeEvidence(state.fence, evidence);
    const parts = [state.brief, describeComponents(state.fence, state.components), text];
    if (state.rejected.length) parts.push(correctionPrompt(state.fence, state.rejected));
    const messages = [new SystemMessage(analysePrompt(state.fence)), new HumanMessage(parts.join("\n\n"))];
    const output = outputSchema(state.components);
    const prompt = estimatePrompt(messages, output);
    const attempts = callsLeft(state.usage, prompt, "analyse");
    if (attempts === 0) {
      return {
        update: { reply: null, partial: true, notices: withNotice(state.notices, LIMIT_NOTICE) },
        summary: "Stopped at the limit.",
      };
    }
    const reply = await askModel(deps.model, { messages, output }, { ...deps, attempts });
    return {
      update: {
        reply: reply.message.text,
        usage: addUsage(state.usage, reply, prompt),
        ...(leftOut && {
          partial: true,
          notices: withNotice(state.notices, {
            code: "evidence_left_out", message: `${leftOut} collected items did not fit into the analysis.`,
          }),
        }),
      },
      summary: state.rejected.length ? "Corrected the findings." : "Drew conclusions from the evidence.",
    };
  }

  async function validateCitations(state: AgentState): Promise<StepResult> {
    const known = new Set((await store.evidence()).map((item) => item.label));
    const accepted = [...state.accepted];
    let rejected: Rejected[] = [];
    if (state.reply !== null) {
      // A correction may repeat the accepted findings. The others fill the places of the refused ones, or, if nothing
      // was accepted, they may be a whole new list.
      const checked = checkFindings(state.reply, state.components, known).filter(({ finding }) =>
        !(state.corrected && finding && state.accepted.some((one) => sameCause(one, finding))));
      const places = state.corrected && accepted.length
        ? state.rejected.map((one) => one.position)
        : Array.from({ length: MAX_FINDINGS }, (_, index) => index + 1);
      for (const [index, position] of places.slice(0, checked.length).entries()) {
        const one = checked[index]!;
        if (one.finding) accepted.push({ ...one.finding, position });
        else rejected.push({ position, draft: one.draft, problems: one.problems });
      }
    } else {
      rejected = state.rejected;
    }

    if (rejected.length && !state.corrected) {
      return {
        update: { accepted, rejected, corrected: true },
        summary: `Sent ${rejected.length} of ${accepted.length + rejected.length} findings back for correction.`,
      };
    }
    // Also those that the correction left out.
    const dropped = new Set([...state.rejected, ...rejected].map((one) => one.position));
    for (const { position } of accepted) dropped.delete(position);
    // The places can have gaps now.
    const findings = accepted.sort((a, b) => a.position - b.position).map((finding, index) => ({ ...finding, position: index + 1 }));
    const ids = await store.saveFindings(findings);
    for (const [index, { position, title, component, causeCategory, qualifier }] of findings.entries()) {
      await emit({ key: `finding:${position}`, type: "finding", data: { id: ids[index]!, title, component, causeCategory, qualifier } });
    }
    return {
      update: {
        accepted: findings, rejected: [],
        notices: withNotice(state.notices, ...[...dropped].map((position): Notice => ({
          code: "finding_dropped", message: `Finding ${position} was dropped, because its evidence could not be confirmed.`,
        }))),
      },
      summary: `Saved ${findings.length} ${findings.length === 1 ? "finding" : "findings"}.`,
    };
  }

  async function finish(state: AgentState): Promise<StepResult> {
    const added: Notice[] = [];
    if (!(await store.evidence()).some((item) => item.kind === "passage")) {
      added.push({ code: "no_runbook", message: "No runbook evidence found" });
    }
    if (state.accepted.length === 0) {
      added.push({ code: "no_findings", message: "The collected evidence did not support any cause." });
    }
    return { update: { notices: withNotice(state.notices, ...added) }, summary: "Finished." };
  }

  return new StateGraph(State)
    .addNode("collect", step("collect", collect))
    .addNode("use_tools", step("use_tools", useTools))
    .addNode("analyse", step("analyse", analyse))
    .addNode("validate_citations", step("validate_citations", validateCitations))
    .addNode("finish", step("finish", finish))
    .addEdge(START, "collect")
    .addConditionalEdges("collect", afterCollect, ["use_tools", "analyse"])
    .addEdge("use_tools", "collect")
    .addEdge("analyse", "validate_citations")
    .addConditionalEdges("validate_citations", afterValidation, ["analyse", "finish"])
    .addEdge("finish", END)
    .compile({ checkpointer });
}

/** After a limit, the last message is the brief or a tool's answer. */
function afterCollect({ messages }: AgentState) {
  const last = messages.at(-1);
  return AIMessage.isInstance(last) && last.tool_calls?.length ? "use_tools" : "analyse";
}

/** validate_citations keeps refused findings in the state only when they may be corrected. */
const afterValidation = ({ rejected }: AgentState) => (rejected.length ? "analyse" : "finish");

const sameCause = (a: Finding, b: Finding) => a.component === b.component && a.causeCategory === b.causeCategory;

/** Whether the call at `index` of the latest turn is the first of its tool in this run. */
function isFirst({ messages }: AgentState, index: number): boolean {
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
