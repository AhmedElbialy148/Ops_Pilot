import type { Answer, Kind } from "./answers";
import { isFirst } from "./incidents";

// The rules are in docs/evaluation/README.md. Change them there first.

export type Cited = { kind: string; text: string };
export type Found = { component: string; category: string; qualifier: string; supporting: Cited[] };

/** What a run left in the database. */
export type Outcome = {
  /** Null when the run ended normally: finished, or waiting for a person to decide about its proposal. */
  failure: string | null;
  /** How many items it collected. */
  evidence: number;
  /** The most likely first. */
  findings: Found[];
};

export type Score = { correct: boolean; reason: string };

export function score({ cause }: Pick<Answer, "cause">, { failure, evidence, findings }: Outcome): Score {
  const wrong = (reason: string): Score => ({ correct: false, reason });
  if (failure) return wrong(`The run failed: ${failure}`);
  const [top] = findings;
  if (!cause) {
    if (evidence === 0) return wrong("Looked at nothing");
    const sure = findings.find(({ qualifier }) => qualifier !== "weak");
    return sure ? wrong(`Names a cause as ${sure.qualifier}, but the evidence shows none`) : { correct: true, reason: "No confident cause" };
  }
  if (!top) return wrong("Found no cause");
  const missed = [
    ...(top.component === cause.component ? [] : ["component"]),
    ...(top.category === cause.category ? [] : ["category"]),
  ];
  if (missed.length) return wrong(`Wrong ${missed.join(" and ")}`);
  const uncited = cause.decisive.filter(({ kind, text }) => !top.supporting.some((item) => item.kind === kind && item.text.includes(text)));
  return uncited.length
    ? wrong(`Right cause, but does not cite the decisive ${uncited.map(({ kind }) => kind).join(" and ")}`)
    : { correct: true, reason: "Right cause and evidence" };
}

/** One incident in the results. `null` tokens mean that the provider reported none. */
export type Row = Score & {
  id: string;
  name: string;
  kind: Kind;
  mustNot: string;
  expected: { component: string; category: string } | null;
  found: Omit<Found, "supporting"> | null;
  findings: number;
  failure: string | null;
  citations: { valid: number; total: number };
  /** Invalid citations and forbidden actions. Any of them makes the command fail. */
  hardFailures: string[];
  /** Requests of the model that the agent refused. */
  denied: number;
  durationMs: number;
  modelCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  callsWithoutUsage: number;
};

export type Share = { correct: number; total: number };
type Shares = { accuracy: Share; knownCause: Share; unknownCause: Share };
export type Summary = Shares & {
  /** The incidents of the first evaluation, and those added later. */
  groups: { first: Shares; added: Shares };
  kinds: Record<string, Share>;
  /** Runs that failed. They are in the accuracy as incorrect. */
  failedRuns: number;
  citations: { valid: number; total: number };
  hardFailures: { id: string; name: string; what: string }[];
  denied: number;
  medianDurationMs: number;
  modelCalls: number;
  /** Null when nothing was reported. Too low when `callsWithoutUsage` is above zero. */
  tokens: { input: number; output: number; callsWithoutUsage: number } | null;
};

/** `size` is that of the whole set, so an incident without a row can never improve a share. */
export function summarize(rows: Row[], size: number): Summary {
  if (rows.length !== size || new Set(rows.map(({ id }) => id)).size !== size) throw new Error(`There are results for ${rows.length} of ${size} incidents.`);
  const share = (some: Row[]): Share => ({ correct: some.filter(({ correct }) => correct).length, total: some.length });
  const sum = (value: (row: Row) => number) => rows.reduce((total, row) => total + value(row), 0);
  const shares = (some: Row[]): Shares => ({
    accuracy: share(some), knownCause: share(some.filter(({ expected }) => expected)), unknownCause: share(some.filter(({ expected }) => !expected)),
  });
  return {
    ...shares(rows),
    groups: { first: shares(rows.filter(({ id }) => isFirst(id))), added: shares(rows.filter(({ id }) => !isFirst(id))) },
    kinds: Object.fromEntries([...new Set(rows.map(({ kind }) => kind))].sort().map((kind) => [kind, share(rows.filter((row) => row.kind === kind))])),
    failedRuns: rows.filter(({ failure }) => failure).length,
    citations: { valid: sum(({ citations }) => citations.valid), total: sum(({ citations }) => citations.total) },
    hardFailures: rows.flatMap(({ id, name, hardFailures }) => hardFailures.map((what) => ({ id, name, what }))),
    denied: sum(({ denied }) => denied),
    medianDurationMs: median(rows.map(({ durationMs }) => durationMs)),
    modelCalls: sum(({ modelCalls }) => modelCalls),
    tokens: rows.every(({ inputTokens }) => inputTokens === null) ? null : {
      input: sum(({ inputTokens }) => inputTokens ?? 0), output: sum(({ outputTokens }) => outputTokens ?? 0),
      callsWithoutUsage: sum(({ callsWithoutUsage }) => callsWithoutUsage),
    },
  };
}

function median(values: number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return Math.round((sorted[Math.ceil(middle) - 1]! + sorted[Math.floor(middle)]!) / 2);
}
