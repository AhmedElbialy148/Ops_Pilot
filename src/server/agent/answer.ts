import "server-only";
import { z } from "zod";
import type { JsonSchema } from "@/server/ai/chat";
import { labels, readJson, text } from "./findings";
import { clean } from "./text";

/** What people read when the evidence has no answer. The model's own words for it are not used. */
export const NOT_COVERED = "The collected evidence does not cover that.";

const MAX_ANSWER = 2_000;

/** `labels` is empty when the evidence does not cover the question. */
export type Answer = { text: string; labels: string[] };

const answerSchema = z.object({
  citations: labels.describe(
    "Labels of the evidence that shows the answer, the most important first. Empty if the evidence does not cover the question."),
  covered: z.boolean().describe("Whether the evidence shows the answer, or at least a part of it."),
  answer: text(MAX_ANSWER).describe("The answer in plain words, without labels. If it is not covered: what is missing."),
});

export const answerOutput = () => z.toJSONSchema(answerSchema, { io: "input" }) as JsonSchema;

export type CheckedAnswer = {
  /** Null when nothing in the reply can be used. */
  answer: Answer | null;
  /** Empty when the reply is right as it is. */
  problems: string[];
  /** What the model wrote, as text. */
  draft: string;
};

/** Text in brackets that looks like labels, such as [L3] or [L3, C1]. */
const CITED = /\s?\[([LCRI]\d+(?:\s*,\s*[LCRI]\d+)*)\]/g;

export function checkAnswer(reply: string, known: ReadonlySet<string>): CheckedAnswer {
  const draft = clean(reply, 4_000);
  const parsed = answerSchema.safeParse(readJson(reply));
  if (!parsed.success) return { answer: null, problems: ["The reply was not JSON with citations, covered and answer."], draft };
  const { covered, citations, answer } = parsed.data;
  if (!covered) return { answer: { text: NOT_COVERED, labels: [] }, problems: [], draft };

  const isKnown = (label: string) => known.has(label);
  const inText = [...answer.matchAll(CITED)].flatMap((match) => match[1]!.split(/\s*,\s*/));
  const unknown = new Set([...citations, ...inText].filter((label) => !isKnown(label)));
  const cited = citations.filter(isKnown);
  const problems: string[] = [];
  if (unknown.size) problems.push(`These labels do not exist: ${[...unknown].join(", ")}.`);
  if (cited.length === 0) problems.push("At least one existing label must support the answer.");
  // Nothing that does not exist may stay in the text either.
  const cleaned = answer.replace(CITED, (all, list: string) => (list.split(/\s*,\s*/).every(isKnown) ? all : "")).trim();
  return { answer: cited.length && cleaned ? { text: cleaned, labels: cited } : null, problems, draft };
}
