import "server-only";
import { z } from "zod";
import {
  CAUSE_CATEGORIES, CAUSE_CATEGORY_MEANING, COMPONENT_MEANING, type CauseCategory,
} from "@/server/demo-shop/vocabulary";
import type { JsonSchema } from "@/server/ai/chat";
import type { Evidence } from "./store";
import { clean } from "./text";

export const QUALIFIERS = {
  well_supported: "Evidence shows both the fault itself and how it leads to the errors, and nothing contradicts it.",
  plausible: "Evidence shows the fault itself, but one step from it to the errors is assumed.",
  weak: "The evidence shows the errors but not the fault behind them, or another cause fits as well.",
} as const;
export type Qualifier = keyof typeof QUALIFIERS;

export const MAX_FINDINGS = 3;
const MAX_LABELS = 12;

export type Finding = {
  title: string;
  component: string;
  causeCategory: CauseCategory;
  qualifier: Qualifier;
  explanation: string;
  /** Labels of saved evidence, such as L3. */
  supporting: string[];
  contradicting: string[];
  nextCheck: string;
};

const keysOf = <Key extends string>(list: Record<Key, string>) => Object.keys(list) as [Key, ...Key[]];
export const text = (max: number) => z.string().trim().min(1).transform((value) => clean(value, max));
/** A model may write [L3] for L3. */
export const labels = z.array(z.string()).transform((list) =>
  [...new Set(list.map((label) => clean(label.trim().replace(/^\[(.*)\]$/, "$1"), 40)))].slice(0, MAX_LABELS));

/** Text in brackets that looks like labels, such as [L3] or [L3, C1]. */
export const CITED = /\s?\[([LCRI]\d+(?:\s*,\s*[LCRI]\d+)*)\]/g;
export const splitLabels = (list: string) => list.split(/\s*,\s*/);
export const citedIn = (written: string) => [...written.matchAll(CITED)].flatMap((match) => splitLabels(match[1]!));

/** What a finding may be judged by. */
type Item = Pick<Evidence, "label" | "kind" | "locator" | "snapshot">;

/** There is no field for a number that says how sure the model is, and other fields are dropped. */
const findingSchema = (components: string[]) =>
  z.object({
    title: text(200).describe("The suspected cause in one short sentence."),
    component: z.enum(components).describe(COMPONENT_MEANING),
    cause_category: z.enum(keysOf(CAUSE_CATEGORIES)).describe(CAUSE_CATEGORY_MEANING),
    // Optional only when it is read: a run that was saved before this field existed can still go on.
    fault_evidence: z.array(z.object({
      label: z.string(),
      shows: z.string().describe("The fact in it that shows the fault, in a few words."),
    })).transform((list) => list.map(({ label }) => label)).pipe(labels).optional().describe(
      "The evidence that shows the fault itself, not only that something failed. Empty if there is none."),
    qualifier: z.enum(keysOf(QUALIFIERS)).describe("Always weak if fault_evidence is empty."),
    explanation: text(2_000).describe("How the evidence leads to this cause, in 2 to 4 sentences. No labels, no percentages."),
    supporting: labels.describe(
      "Labels of the evidence that shows this cause. First every info or warning log with a version, counter, duration, date " +
      "or address that fits it. Then the change that caused it, if any. Then at most two errors."),
    contradicting: labels.describe("Labels of evidence that speaks against it. Empty if there is none."),
    next_check: text(500).describe("One concrete thing a person should check next to confirm or rule it out."),
  });

export const outputSchema = (components: string[]) =>
  z.toJSONSchema(z.object({ findings: z.array(findingSchema(components).required({ fault_evidence: true })) }), { io: "input" }) as JsonSchema;

/** Undefined when it is not JSON. Some models wrap JSON in a code block even when asked not to. */
export function readJson(reply: string): unknown {
  try {
    return JSON.parse(reply.trim().replace(/^```(?:json)?\s*([^]*?)\s*```$/, "$1"));
  } catch {
    return undefined;
  }
}

export type Checked =
  | { finding: Finding; problems: null }
  /** `draft` is what the model wrote, as text. */
  | { finding: null; problems: string[]; draft: string };

/** Checks each finding on its own, so that one mistake does not cost the others. */
export function checkFindings(reply: string, components: string[], evidence: Item[]): Checked[] {
  const drafts = (readJson(reply) as { findings?: unknown } | null | undefined)?.findings;
  if (!Array.isArray(drafts)) {
    return [{ finding: null, problems: ["The reply was not JSON with a list named findings."], draft: clean(reply, 1_000) }];
  }
  return drafts.slice(0, MAX_FINDINGS).map((draft) => check(draft, components, evidence));
}

function check(draft: unknown, components: string[], evidence: Item[]): Checked {
  const known = new Set(evidence.map(({ label }) => label));
  const refused = (problems: string[]): Checked => ({
    finding: null, problems, draft: clean(JSON.stringify(draft) ?? "", 4_000),
  });
  const parsed = findingSchema(components).safeParse(draft);
  if (!parsed.success) {
    return refused(parsed.error.issues.map((issue) => clean(`${issue.path.join(".") || "finding"}: ${issue.message}`, 300)).slice(0, 10));
  }
  const { cause_category, next_check, fault_evidence: fault, supporting, ...rest } = parsed.data;
  const finding: Finding = {
    ...rest, causeCategory: cause_category, nextCheck: next_check,
    supporting: [...new Set([...(fault ?? []), ...supporting])].slice(0, MAX_LABELS),
  };
  const problems: string[] = [];
  const inText = citedIn(`${finding.title} ${finding.explanation} ${finding.nextCheck}`);
  const unknown = [...finding.supporting, ...finding.contradicting, ...inText].filter((label) => !known.has(label));
  if (unknown.length) problems.push(`These labels do not exist: ${[...new Set(unknown)].join(", ")}.`);
  if (!finding.supporting.some((label) => known.has(label))) problems.push("At least one existing label must support the finding.");
  const both = finding.supporting.filter((label) => finding.contradicting.includes(label));
  if (both.length) problems.push(`These labels are listed as both supporting and contradicting: ${both.join(", ")}.`);
  if (problems.length) return refused(problems);
  const shown = evidence.some((item) => (fault ?? supporting).includes(item.label) && canShowFault(item));
  return { finding: shown ? finding : lowered(finding), problems: null };
}

const NOT_SHOWN = "The cited evidence shows the errors, but not the fault behind them, so this cause is only a guess.";

/** Says why in the text, because the model wrote the rest of it with more confidence. */
const lowered = (finding: Finding): Finding => finding.qualifier === "weak" ? finding
  : { ...finding, qualifier: "weak", explanation: `${NOT_SHOWN} ${finding.explanation}` };

/**
 * A runbook or an earlier incident says nothing about this time, and an error says that something failed. Whether another
 * log or a change really shows the fault is for the model to say.
 */
const canShowFault = ({ kind, locator, snapshot }: Item) =>
  kind === "change" || (kind === "log" && (!/ \/ (?:error|fatal)$/.test(locator) || statesCondition(snapshot)));

/** Conditions that an error can prove by itself: something has expired or is used up. */
const CONDITIONS = [
  /certificate has expired|CERT_HAS_EXPIRED|no space left|\bENOSPC\b/i,
  /\b(?:notAfter|not after|expired|valid until)\b.{0,40}\b\d{4}-\d\d-\d\d/i,
  /\b(?:9\d|100)(?:\.\d+)?\s?(?:%|percent\b)/i,
  // All of it, such as 20 of 20 or 50 GB / 50 GB.
  /(?<![\d.])(\d+(?:\.\d+)?)\s?(?:[kmgt]i?b)?\s?(?:\/|\bof\b)\s?\1(?![\d.])/i,
  /\b(?:free|available|idle|remaining)["\s:=]{1,3}0\b(?!\.)|(?<![\d.])0\s?(?:[kmgt]i?b|bytes)?\s(?:free|available|remaining)\b/i,
];
const statesCondition = (text: string) => {
  // The last of 3 attempts is not a limit of the system.
  const rest = text.replace(/\b(?:attempt|try|retry|retries)\b\W{0,3}\d+(?:\s?(?:\/|of)\s?\d+)?/gi, "");
  return CONDITIONS.some((condition) => condition.test(rest));
};
