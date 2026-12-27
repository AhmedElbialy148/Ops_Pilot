import "server-only";
import { MAX_CONTEXT_BYTES } from "./limits";
import { evidenceLine, inTurns } from "./prompts";
import type { Evidence } from "./store";
import type { Finding } from "./findings";
import { clean, jsonLine, quote } from "./text";

/** An earlier question of the same investigation. `labels` are those its answer cites. */
export type Exchange = { question: string; answer: string; labels: string[] };

/** What a question starts from, besides the evidence. */
export type Known = {
  /** The incident, as describeIncident() writes it. */
  incident: string;
  findings: Finding[];
  /** The oldest first. */
  exchanges: Exchange[];
  question: string;
};

const FINDINGS_BYTES = 12_000;
const EXCHANGES_BYTES = 16_000;
const FULL_EXCHANGES = 3;
/** Characters of a text that is shortened. */
const SHORT = 160;

const bytes = (line: string) => Buffer.byteLength(line) + 1;
const total = (lines: string[]) => lines.reduce((sum, line) => sum + bytes(line), 0);

/**
 * Everything the model needs to know for one question, within MAX_CONTEXT_BYTES however long the history is. In full:
 * the question, the findings, the last exchanges, and the evidence that these cite. `found` holds the labels that this
 * question's own searches returned, and `leftOut` says how many of those did not fit in full.
 */
export function describeKnown(
  fence: string, { incident, findings, exchanges, question }: Known, evidence: Evidence[], found: string[] = [],
): { text: string; leftOut: number } {
  const asked = jsonLine(question);
  const findingLines = fitFindings(findings);
  let left = MAX_CONTEXT_BYTES - bytes(incident) - bytes(asked) - total(findingLines);
  const exchangeLines = fitExchanges(exchanges, Math.min(EXCHANGES_BYTES, left / 2));
  left -= total(exchangeLines);
  const cited = [
    ...findings.flatMap((finding) => [...finding.supporting, ...finding.contradicting]), ...found,
    ...exchanges.toReversed().flatMap((exchange) => exchange.labels),
  ];
  const { lines, leftOut } = fitEvidence(evidence, cited, found, left);
  const part = (title: string, content: string[]) => `${title}\n${content.length ? quote(fence, content) : "None."}`;
  return {
    text: [
      incident,
      part("Findings so far, the most likely cause first:", findingLines),
      part("Earlier questions and answers, the oldest first:", exchangeLines),
      part("Evidence, each with its label:", lines),
      part("The question:", [asked]),
    ].join("\n\n"),
    leftOut,
  };
}

/** Always all of them. Their texts are cut only when they are unusually long. */
function fitFindings(findings: Finding[]): string[] {
  const lines = (max: number) => findings.map(({ title, component, causeCategory, qualifier, explanation, supporting, contradicting, nextCheck }) =>
    jsonLine({
      title: clean(title, max), component, cause_category: causeCategory, qualifier, explanation: clean(explanation, max), supporting,
      contradicting, next_check: clean(nextCheck, max),
    }));
  return [2_000, 800].map(lines).find((all) => total(all) <= FINDINGS_BYTES) ?? lines(SHORT);
}

/** The newest matter most: the last few in full, then shortened ones for as long as there is room. */
function fitExchanges(exchanges: Exchange[], limit: number): string[] {
  const kept: string[] = [];
  let size = 0;
  for (const [age, { question, answer, labels }] of exchanges.toReversed().entries()) {
    const line = (max: number) => jsonLine({ question: clean(question, max), answer: clean(answer, max), cited: labels });
    const fitting = (age < FULL_EXCHANGES ? [Infinity, SHORT] : [SHORT]).map(line).find((one) => size + bytes(one) <= limit);
    if (!fitting) break;
    size += bytes(fitting);
    kept.unshift(fitting);
  }
  return kept;
}

const shortened = ({ label, locator, at, snapshot }: Evidence) =>
  `${label} ${jsonLine({ source: locator, ...(at && { at }), text: clean(snapshot, SHORT), ...(snapshot.length > SHORT && { shortened: true }) })}`;
const listed = ({ label, locator, at }: Evidence) => `${label} ${jsonLine({ source: locator, ...(at && { at }) })}`;

function fitEvidence(evidence: Evidence[], cited: string[], found: string[], limit: number): { lines: string[]; leftOut: number } {
  const byLabel = new Map(evidence.map((item) => [item.label, item]));
  const kept = new Map<string, string>();
  let size = 0;
  /** Adds items, or replaces them by a longer form, where there is room. */
  const add = (items: Evidence[], form: (item: Evidence) => string) => {
    for (const item of items) {
      const line = form(item);
      const more = bytes(line) - (kept.has(item.label) ? bytes(kept.get(item.label)!) : 0);
      if (more <= 0 || size + more > limit) continue;
      kept.set(item.label, line);
      size += more;
    }
  };
  const others = inTurns(evidence);
  add([...new Set(cited)].flatMap((label) => byLabel.get(label) ?? []), evidenceLine);
  add(others, listed);
  add(others, shortened);
  add(others, evidenceLine);
  return {
    lines: evidence.flatMap(({ label }) => kept.get(label) ?? []),
    leftOut: [...new Set(found)].filter((label) => byLabel.has(label) && kept.get(label) !== evidenceLine(byLabel.get(label)!)).length,
  };
}
