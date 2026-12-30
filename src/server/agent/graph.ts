import "server-only";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { Annotation, END, interrupt, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import { askModel, ChatError } from "@/server/ai/chat";
import {
  collectingState, collectingSteps, hasSearched, LIMIT_NOTICE, newFence, startCollecting, wantsTools, withNotice, type AgentDeps,
  type StepResult as Result,
} from "./collecting";
import type { Notice } from "./events";
import { checkFindings, MAX_FINDINGS, outputSchema, type Finding } from "./findings";
import { addUsage, callsLeft, estimatePrompt } from "./limits";
import {
  analysePrompt, collectPrompt, correctionPrompt, describeComponents, describeEvidence, describeFindings, describeIncident, proposePrompt,
  type Brief,
} from "./prompts";
import { composeTicket, draftOutput, plainDraft, readDraft, worthATicket, type Draft } from "./proposal";
import type { Evidence, PlacedFinding } from "./store";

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

/**
 * collect ⇄ use_tools → analyse ⇄ validate_citations → propose_ticket → await_approval → create_ticket or record_denial
 * → finish. Without a finding that is good enough, validate_citations goes to finish.
 */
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
    const evidence = await store.evidence();
    const accepted = [...state.accepted];
    let rejected: Rejected[] = [];
    if (state.reply !== null) {
      // A correction may repeat the accepted findings. The others fill the places of the refused ones, or, if nothing
      // was accepted, they may be a whole new list.
      const checked = checkFindings(state.reply, state.components, evidence).filter(({ finding }) =>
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

  /** Saves the exact text of a ticket for a person to decide about. Never fails the run because of the model. */
  async function proposeTicket(state: AgentState): Promise<StepResult> {
    const finding = worthATicket(state.accepted)!;
    const evidence = await store.evidence();
    const { draft, usage } = await draftTicket(state, finding, evidence);
    // If this step is repeated, the first text stays.
    const { id, title } = await store.saveProposal(composeTicket(draft ?? plainDraft(finding), finding, evidence, deps.incident));
    await emit({ key: "approval", type: "approval_requested", data: { id, title } });
    return {
      // The notice is known before the pause, so that whoever decides can read it.
      update: { usage, notices: withNotice(state.notices, ...(await missingRunbook())) },
      summary: draft ? "Proposed a ticket." : "Proposed a ticket in the words of the finding.",
    };
  }

  /** The draft is null when the model could not be asked, or wrote nothing that can be used. */
  async function draftTicket(
    state: AgentState, finding: PlacedFinding, evidence: Evidence[],
  ): Promise<{ draft: Draft | null; usage: AgentState["usage"] }> {
    const findings = [finding, ...state.accepted.filter((one) => one !== finding)];
    const cited = new Set(findings.flatMap(({ supporting, contradicting }) => [...supporting, ...contradicting]));
    const shown = evidence.filter(({ label }) => cited.has(label));
    const messages = [
      new SystemMessage(proposePrompt(state.fence)),
      new HumanMessage([state.brief, describeFindings(state.fence, findings), describeEvidence(state.fence, shown).text].join("\n\n")),
    ];
    const output = draftOutput();
    const prompt = estimatePrompt(messages, output);
    const attempts = callsLeft(state.usage, prompt, "analyse");
    if (attempts === 0) return { draft: null, usage: state.usage };
    try {
      const reply = await askModel(deps.model, { messages, output }, { ...deps, attempts });
      return { draft: readDraft(reply.message.text, cited), usage: addUsage(state.usage, reply, prompt, reply) };
    } catch (error) {
      if (!(error instanceof ChatError)) throw error;
      return { draft: null, usage: addUsage(state.usage, error, prompt, null) };
    }
  }

  /** Waits. Runs again from its beginning when the run goes on, so nothing else may be in here. */
  const awaitApproval = () => {
    interrupt("approval");
    return {};
  };

  /** What the pause was ended with counts for nothing. Only the saved decision does. */
  async function afterApproval() {
    const status = (await store.proposal())?.status;
    return status === "approved" ? "create_ticket" : status === "denied" ? "record_denial" : "await_approval";
  }

  const createTicket = async (): Promise<StepResult> => ({ update: {}, summary: `Created ticket #${await store.createTicket()}.` });

  const recordDenial = async (): Promise<StepResult> => ({ update: {}, summary: "The proposal was denied, so no ticket was created." });

  const missingRunbook = async (): Promise<Notice[]> =>
    (await store.evidence()).some((item) => item.kind === "passage") ? [] : [{ code: "no_runbook", message: "No runbook evidence found" }];

  async function finish(state: AgentState): Promise<StepResult> {
    if (!hasSearched(state)) {
      // Not the notices below: they would sound as if something had been looked at.
      const notice: Notice = { code: "nothing_searched", message: "No search worked, so nothing is known about the cause." };
      return { update: { partial: true, notices: withNotice(state.notices, notice) }, summary: "Finished without evidence." };
    }
    const added = await missingRunbook();
    if (state.accepted.length === 0) {
      added.push({ code: "no_findings", message: "The cause is not known, because the collected evidence does not show it. Check what the service did just before its first error, and what its logs leave out." });
    }
    return { update: { notices: withNotice(state.notices, ...added) }, summary: "Finished." };
  }

  return new StateGraph(State)
    .addNode("collect", step("collect", collect))
    .addNode("use_tools", step("use_tools", useTools))
    .addNode("analyse", step("analyse", analyse))
    .addNode("validate_citations", step("validate_citations", validateCitations))
    .addNode("propose_ticket", step("propose_ticket", proposeTicket))
    .addNode("await_approval", awaitApproval)
    .addNode("create_ticket", step("create_ticket", createTicket))
    .addNode("record_denial", step("record_denial", recordDenial))
    .addNode("finish", step("finish", finish))
    .addEdge(START, "collect")
    .addConditionalEdges("collect", (state) => (wantsTools(state) ? "use_tools" : "analyse"), ["use_tools", "analyse"])
    .addEdge("use_tools", "collect")
    .addEdge("analyse", "validate_citations")
    .addConditionalEdges("validate_citations", afterValidation, ["analyse", "propose_ticket", "finish"])
    .addEdge("propose_ticket", "await_approval")
    .addConditionalEdges("await_approval", afterApproval, ["create_ticket", "record_denial", "await_approval"])
    .addEdge("create_ticket", "finish")
    .addEdge("record_denial", "finish")
    .addEdge("finish", END)
    .compile({ checkpointer });
}

/** validate_citations keeps refused findings in the state only when they may be corrected. */
const afterValidation = ({ rejected, accepted }: AgentState) =>
  rejected.length ? "analyse" : worthATicket(accepted) ? "propose_ticket" : "finish";

const sameCause = (a: Finding, b: Finding) => a.component === b.component && a.causeCategory === b.causeCategory;
