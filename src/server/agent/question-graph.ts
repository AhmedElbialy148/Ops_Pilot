import "server-only";
import { HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import { Annotation, END, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import { askModel } from "@/server/ai/chat";
import { answerOutput, checkAnswer, NOT_COVERED, type CheckedAnswer } from "./answer";
import {
  collectingState, collectingSteps, LIMIT_NOTICE, newFence, startCollecting, wantsTools, withNotice, type AgentDeps,
  type StepResult as Result,
} from "./collecting";
import { describeKnown, type Known } from "./context";
import { addUsage, callsLeft, estimatePrompt } from "./limits";
import { answerPrompt, collectForQuestionPrompt, correctAnswerPrompt, describeIncident, type Brief } from "./prompts";
import type { Evidence } from "./store";

const State = Annotation.Root({
  ...collectingState,
  known: Annotation<Known>,
  /** The model's last answer, unchecked. Null when it could not be asked. */
  reply: Annotation<string | null>,
  /** The first answer, when it was sent back. */
  rejected: Annotation<CheckedAnswer | null>,
  /** Whether the answer still has to be corrected. */
  again: Annotation<boolean>,
});
export type QuestionState = typeof State.State;
type StepResult = Result<QuestionState>;

/** What a question starts from. Like startState(), it holds no IDs. */
export function startQuestion(brief: Brief, earlier: Omit<Known, "incident">, evidence: Evidence[]): QuestionState {
  const fence = newFence();
  const known = { incident: describeIncident(fence, brief), ...earlier };
  const { text } = describeKnown(fence, known, evidence);
  return {
    ...startCollecting(fence, `${text}\n\nIs more evidence needed to answer the question?`),
    known, reply: null, rejected: null, again: false,
  };
}

/** collect ⇄ use_tools → answer ⇄ validate_citations → finish. It has no step that could propose a ticket. */
export function questionGraph(deps: AgentDeps, checkpointer: BaseCheckpointSaver) {
  const { store } = deps;
  const { step, collect, useTools } = collectingSteps(deps, { prompt: collectForQuestionPrompt, mustSearch: false });

  async function answer(state: QuestionState): Promise<StepResult> {
    const found = state.messages.flatMap((message) => (ToolMessage.isInstance(message) ? (message.artifact as string[]) : []));
    const { text, leftOut } = describeKnown(state.fence, state.known, await store.evidence(), found);
    const parts = [text, ...(state.rejected ? [correctAnswerPrompt(state.fence, state.rejected)] : [])];
    const messages = [new SystemMessage(answerPrompt(state.fence)), new HumanMessage(parts.join("\n\n"))];
    const output = answerOutput();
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
            code: "evidence_left_out", message: `${leftOut} collected ${leftOut === 1 ? "item" : "items"} did not fit into the answer in full.`,
          }),
        }),
      },
      summary: state.rejected ? "Corrected the answer." : "Wrote an answer.",
    };
  }

  async function validateCitations(state: QuestionState): Promise<StepResult> {
    let checked: CheckedAnswer | null = null;
    if (state.reply !== null) {
      checked = checkAnswer(state.reply, new Set((await store.evidence()).map((item) => item.label)));
      if (checked.problems.length && !state.rejected) {
        return { update: { rejected: checked, again: true }, summary: "Sent the answer back for correction." };
      }
    }
    // What was right in the first answer still counts when the model could not be asked again.
    const final = (checked ?? state.rejected)?.answer ?? null;
    if (!final && !checked) return { update: { again: false }, summary: "There is no answer to check." };
    const { text, labels } = final ?? { text: NOT_COVERED, labels: [] };
    await store.saveAnswer(text, labels);
    return {
      update: {
        again: false,
        ...(!final && {
          notices: withNotice(state.notices, {
            code: "answer_dropped", message: "An answer was dropped, because its evidence could not be confirmed.",
          }),
        }),
      },
      summary: labels.length ? `Saved the answer with ${labels.length} ${labels.length === 1 ? "citation" : "citations"}.`
        : "Saved that the evidence does not cover the question.",
    };
  }

  const finish = async (): Promise<StepResult> => ({ update: {}, summary: "Finished." });

  return new StateGraph(State)
    .addNode("collect", step("collect", collect))
    .addNode("use_tools", step("use_tools", useTools))
    .addNode("answer", step("answer", answer))
    .addNode("validate_citations", step("validate_citations", validateCitations))
    .addNode("finish", step("finish", finish))
    .addEdge(START, "collect")
    .addConditionalEdges("collect", (state) => (wantsTools(state) ? "use_tools" : "answer"), ["use_tools", "answer"])
    .addEdge("use_tools", "collect")
    .addEdge("answer", "validate_citations")
    .addConditionalEdges("validate_citations", ({ again }) => (again ? "answer" : "finish"), ["answer", "finish"])
    .addEdge("finish", END)
    .compile({ checkpointer });
}
