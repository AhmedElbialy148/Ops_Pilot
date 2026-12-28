import "server-only";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { Annotation, END, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import { askModel } from "@/server/ai/chat";
import {
  collectingState, collectingSteps, hasSearched, LIMIT_NOTICE, newFence, startCollecting, wantsTools, withNotice, type AgentDeps,
  type StepResult as Result,
} from "./collecting";
import type { Notice } from "./events";
import { checkFindings, MAX_FINDINGS, outputSchema, type Finding } from "./findings";
import { addUsage, callsLeft, estimatePrompt } from "./limits";
import {
  analysePrompt, collectPrompt, correctionPrompt, describeComponents, describeEvidence, describeIncident, type Brief,
} from "./prompts";
import type { PlacedFinding } from "./store";

type Rejected = { position: number; draft: string; problems: string[] };

const State = Annotation.Root({
  ...collectingState,
  brief: Annotation<string>,
  components: Annotation<string[]>,
  /** The model's last list of findings, unchecked. Null when it could not be asked. */
  reply: Annotation<string | null>,
  accepted: Annotation<PlacedFinding[]>,
  rejected: Annotation<Rejected[]>,
  corrected: Annotation<boolean>,
});
export type AgentState = typeof State.State;
type StepResult = Result<AgentState>;

/** What an investigation starts from. Holds no IDs: those stay in AgentDeps, which the model cannot influence. */
export function startState(brief: Brief, components: string[]): AgentState {
  const fence = newFence();
  const text = describeIncident(fence, brief);
  return {
    ...startCollecting(fence, `${text}\n\nCollect the evidence.`),
    brief: text, components, reply: null, accepted: [], rejected: [], corrected: false,
  };
}

/** collect ⇄ use_tools → analyse ⇄ validate_citations → finish. */
export function investigationGraph(deps: AgentDeps, checkpointer: BaseCheckpointSaver) {
  const { store, emit } = deps;
  const { step, collect, useTools } = collectingSteps(deps, { prompt: collectPrompt, mustSearch: true });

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
        usage: addUsage(state.usage, reply, prompt, reply),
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
    if (!hasSearched(state)) {
      // Not the notices below: they would sound as if something had been looked at.
      const notice: Notice = { code: "nothing_searched", message: "No search worked, so nothing is known about the cause." };
      return { update: { partial: true, notices: withNotice(state.notices, notice) }, summary: "Finished without evidence." };
    }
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
    .addConditionalEdges("collect", (state) => (wantsTools(state) ? "use_tools" : "analyse"), ["use_tools", "analyse"])
    .addEdge("use_tools", "collect")
    .addEdge("analyse", "validate_citations")
    .addConditionalEdges("validate_citations", afterValidation, ["analyse", "finish"])
    .addEdge("finish", END)
    .compile({ checkpointer });
}

/** validate_citations keeps refused findings in the state only when they may be corrected. */
const afterValidation = ({ rejected }: AgentState) => (rejected.length ? "analyse" : "finish");

const sameCause = (a: Finding, b: Finding) => a.component === b.component && a.causeCategory === b.causeCategory;
