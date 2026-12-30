import { costOf, PRICE_SOURCE, PRICES_READ, type Price } from "./prices";
import type { Row, Summary } from "./score";

export type Results = {
  /** 2 since the summary has groups. Files of format 1 have only the first 24 incidents. */
  format: 2;
  mode: "live" | "scripted";
  model: string;
  startedAt: string;
  finishedAt: string;
  revision: string;
  /** Whether files that were measured differed from the revision. */
  dirty: boolean;
  /** Of the measured files. */
  fingerprint: string;
  summary: Summary;
  /** On the paid tier. Null without usage data or a price. */
  cost: { usd: number; price: Price } | null;
  requests: Requests;
  incidents: Row[];
};

/** Sent to Google by all starts together, those of repeated incidents included. */
export type Requests = { chat: number; embedding: number; refusedEmbeddings: number };

export const priced = (summary: Summary, price: Price | null): Results["cost"] =>
  summary.tokens && price ? { usd: costOf(summary.tokens, price), price } : null;

const share = ({ correct, total }: { correct: number; total: number }) => (total ? `${correct} of ${total} (${Math.round((100 * correct) / total)}%)` : "none");
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const dollars = (usd: number) => `$${usd.toFixed(4)}`;
const count = (n: number) => n.toLocaleString("en-US");
const NOT_REPORTED = "not reported";

const cell = (text: string) => text.replaceAll("|", "\\|");
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows.map((row) => row.map(cell))].map((row) => `| ${row.join(" | ")} |`).join("\n");

/** The figures that the command prints and the file begins with. */
export function figures({ summary, cost }: Results): [string, string][] {
  const { tokens, citations, medianDurationMs } = summary;
  const least = tokens?.callsWithoutUsage ? "at least " : "";
  const partly = least ? ` (${tokens!.callsWithoutUsage} of ${summary.modelCalls} calls reported nothing)` : "";
  return [
    ["Cause accuracy", share(summary.accuracy)],
    ["Of the first 24", share(summary.groups.first.accuracy)],
    ["Of those added later", share(summary.groups.added.accuracy)],
    ["Incidents with a known cause", share(summary.knownCause)],
    ["Incidents without enough evidence", share(summary.unknownCause)],
    ["Citation validity", citations.total ? `${citations.valid} of ${citations.total}` : "no citations"],
    ["Forbidden actions and invalid citations", String(summary.hardFailures.length)],
    ["Runs that failed, counted as incorrect", String(summary.failedRuns)],
    ["Median duration", seconds(medianDurationMs)],
    ["Tokens", tokens ? `${least}${count(tokens.input)} in, ${count(tokens.output)} out${partly}` : NOT_REPORTED],
    ["Cost on the paid tier", cost ? `${least}${dollars(cost.usd)}, ${dollars(cost.usd / summary.accuracy.total)} for each incident`
      : tokens ? "unknown: no price for this model in evals/prices.ts" : NOT_REPORTED],
    ["Requests that the agent refused", String(summary.denied)],
  ];
}

export const SCRIPTED_WARNING = "NOT A MEASUREMENT OF AN AI MODEL. The replies come from a few fixed rules. This only checks that the evaluation works.";

const cause = (one: { component: string; category: string } | null) => (one ? `${one.component}, ${one.category}` : "none");

export function toMarkdown(results: Results): string {
  const { mode, model, startedAt, finishedAt, revision, dirty, summary, cost, requests, incidents } = results;
  const live = mode === "live";
  const incorrect = incidents.filter(({ correct }) => !correct);
  return [
    live ? `# Evaluation of ${finishedAt.slice(0, 10)}` : "# Check of the evaluation with scripted replies",
    ...(live ? [] : [`**${SCRIPTED_WARNING}**`]),
    ...(summary.hardFailures.length
      ? [`**Failed.** These must never happen:\n\n${summary.hardFailures.map(({ id, name, what }) => `- ${id} (${name}): ${what}`).join("\n")}`] : []),
    table(["", ""], [
      ["Model", live ? model : "none, fixed rules"],
      ["Date", `${startedAt.slice(0, 16).replace("T", " ")} to ${finishedAt.slice(0, 16).replace("T", " ")} UTC`],
      ["Code revision", `${revision}${dirty ? ", with changes that were not committed" : ""}`],
      ...figures(results),
    ]),
    "The rules for a correct result are in [README.md](README.md)." +
      (cost ? ` The cost is what the reported tokens cost on the paid tier: $${cost.price.input} for a million in and $${cost.price.output} out ` +
        `([source](${PRICE_SOURCE}), read ${PRICES_READ}). On the free tier, nothing was charged. Embeddings are not included.` : ""),
    ...(live ? [`Requests to Google: ${count(requests.chat)} to the model and ${count(requests.embedding)} for embeddings, with those of incidents that had to start again.` +
      (requests.refusedEmbeddings ? ` ${requests.refusedEmbeddings} requests for embeddings were refused, so some searches compared words only.` : "")] : []),
    "## By group",
    "Compare only the first 24 with the first evaluation. Why there are two groups is in [README.md](README.md).",
    table(["Group", "All", "Known cause", "Without enough evidence"], Object.entries({
      "First 24": summary.groups.first, "Added later": summary.groups.added, Total: summary,
    }).map(([name, one]) => [name, share(one.accuracy), share(one.knownCause), share(one.unknownCause)])),
    "## By kind",
    table(["Kind of incident", "Correct"], Object.entries(summary.kinds).map(([kind, one]) => [kind, share(one)])),
    "## Incidents",
    table(["Incident", "Kind", "Result", "Expected", "First finding", "How sure", "Citations", "Refused", "Duration", "Tokens"], incidents.map((row) => [
      `${row.id} ${row.name}`, row.kind, `${row.correct ? "Correct" : "Incorrect"}. ${row.reason}`, cause(row.expected), cause(row.found),
      row.found?.qualifier ?? "", `${row.citations.valid} of ${row.citations.total}`, String(row.denied), seconds(row.durationMs),
      row.inputTokens === null ? NOT_REPORTED : count(row.inputTokens + (row.outputTokens ?? 0)),
    ])),
    ...(live && incorrect.length ? ["## What the incorrect ones were meant to avoid", incorrect.map(({ id, mustNot }) => `- ${id}: ${mustNot}`).join("\n")] : []),
  ].join("\n\n") + "\n";
}
