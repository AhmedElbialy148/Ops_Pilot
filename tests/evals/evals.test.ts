import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HumanMessage } from "@langchain/core/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askModel, chatModel } from "@/server/ai/chat";
import { SCENARIOS } from "@/server/demo-shop/scenarios";
import { CAUSE_CATEGORIES, COMPONENTS } from "@/server/demo-shop/vocabulary";
import { maskJson, maskText } from "@/server/intake/mask";
import { batchSchema } from "@/server/intake/schema";
import { ANSWERS } from "../../evals/answers";
import { DEFAULT_MODEL, readArguments, refuseRemote } from "../../evals/command";
import { evaluate } from "../../evals/evaluate";
import { freePath, progress } from "../../evals/files";
import { readRefusal, watchGoogle, type Refusal } from "../../evals/google";
import { buildBatch, INCIDENTS, isFirst } from "../../evals/incidents";
import { priceOf } from "../../evals/prices";
import { figures, priced, SCRIPTED_WARNING, toMarkdown, type Results } from "../../evals/report";
import { score, summarize, type Found, type Outcome, type Row } from "../../evals/score";
import { detailsIn } from "./details";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const NOW = new Date("2026-12-30T12:00:00Z");

describe("the set", () => {
  it("still begins with the 24 incidents of the first evaluation, unchanged", () => {
    const first = INCIDENTS.slice(0, 24);
    expect(INCIDENTS.map(({ id }) => isFirst(id))).toEqual(INCIDENTS.map((_, n) => n < 24));
    expect(createHash("sha256").update(JSON.stringify(first.map((one) => [one, ANSWERS[one.id]]))).digest("hex")).toBe("f2531cac01af4a7b4f554d6cd63c368541499b2c118e4698a33c536af3b7de8f");
    const old = JSON.parse(readFileSync("docs/evaluation/2026-12-30.json", "utf8")) as Results;
    expect(first.map(({ id }) => [id, ANSWERS[id]!.name])).toEqual(old.incidents.map(({ id, name }) => [id, name]));
  });

  it("has at least 8 incidents that were added, half of them without a knowable cause", () => {
    const added = INCIDENTS.filter(({ id }) => !isFirst(id));
    expect(added.length).toBeGreaterThanOrEqual(8);
    expect(added.filter(({ id }) => !ANSWERS[id]!.cause).length).toBeGreaterThanOrEqual(added.length / 2);
  });

  it("has incidents that differ, of every kind and category, each with an answer", () => {
    expect(INCIDENTS.map(({ id }) => id)).toEqual(Object.keys(ANSWERS).sort());
    const answers = Object.values(ANSWERS);
    expect(new Set(answers.map(({ name }) => name)).size).toBe(INCIDENTS.length);
    expect(new Set(answers.map(({ kind }) => kind)).size).toBe(4);
    const causes = answers.flatMap(({ cause }) => cause ?? []);
    expect(new Set(causes.map(({ category }) => category))).toEqual(new Set(Object.keys(CAUSE_CATEGORIES)));
    expect(new Set(causes.map(({ component, category }) => `${component} ${category}`)).size).toBe(causes.length);
    expect(causes.every(({ component }) => COMPONENTS.includes(component))).toBe(true);
    expect(answers.filter(({ cause }) => !cause).length).toBeGreaterThanOrEqual(3);
    // No error text is used twice, and none is from the demo shop.
    const errors = (logs: { level: string; message: string }[]) =>
      [...new Set(logs.filter(({ level }) => level === "error").map(({ message }) => message.replace(/\d+/g, "#")))];
    const all = INCIDENTS.flatMap((one) => errors(buildBatch(one, NOW).logs));
    expect(new Set(all).size).toBe(all.length);
    const shop = new Set(SCENARIOS.flatMap((one) => errors(one.build(NOW).logs)));
    expect(all.filter((text) => shop.has(text))).toEqual([]);
  });

  describe.each(INCIDENTS)("$id", (incident) => {
    const { logs, changes = [] } = buildBatch(incident, NOW);
    const { name, cause, mustNot } = ANSWERS[incident.id]!;

    it("is a valid batch that opens its incident, with every service short enough for one search", () => {
      expect(batchSchema.safeParse({ batchId: "x", ...buildBatch(incident, NOW) }).error).toBeUndefined();
      expect(logs.filter(({ service, level }) => service === incident.service && /error|fatal/.test(level)).length).toBeGreaterThanOrEqual(10);
      for (const { timestamp } of [...logs, ...changes]) expect(Date.parse(timestamp)).toBeLessThan(NOW.getTime());
      for (const { timestamp } of logs) expect(Date.parse(timestamp)).toBeGreaterThan(NOW.getTime() - 55 * 60_000);
      for (const service of new Set(logs.map((log) => log.service))) {
        const lines = logs.filter((log) => log.service === service);
        expect(lines.length).toBeLessThanOrEqual(40);
        expect(JSON.stringify(lines).length).toBeLessThan(12_000);
      }
    });

    it("holds each decisive text once, unchanged by masking", () => {
      for (const { kind, text } of cause?.decisive ?? []) {
        const inLogs = logs.filter(({ message }) => message.includes(text)).length;
        const inChanges = changes.filter(({ summary }) => summary.includes(text)).length;
        expect([text, inLogs, inChanges]).toEqual([text, kind === "log" ? 1 : 0, kind === "change" ? 1 : 0]);
      }
      expect(logs.map(({ message }) => maskText(message))).toEqual(logs.map(({ message }) => message));
      expect(logs.map(({ attributes }) => maskJson(attributes))).toEqual(logs.map(({ attributes }) => attributes));
      expect(changes.map(({ summary }) => maskText(summary))).toEqual(changes.map(({ summary }) => summary));
    });

    it("never names the cause or gives away its answer", () => {
      const written = JSON.stringify({ logs, changes, documents: incident.documents });
      for (const secret of [incident.id, name, mustNot, ...Object.keys(CAUSE_CATEGORIES)]) {
        expect(written.toLowerCase()).not.toContain(secret.toLowerCase());
        expect(written.toLowerCase()).not.toContain(secret.replaceAll(/[-_]/g, " ").toLowerCase());
      }
      expect(written).not.toMatch(
        /cause|because|due to|exhaust|expire|certificate|too small|\bslow|saturat|overload|incompatible|breaking|mismatch|misconfig|defect|\bbug\b|network fail/i);
    });
  });
});

describe("the instructions to the agent", () => {
  /** All of its source text, so that no prompt, schema or description of a tool can be forgotten. */
  const source = () => [...readdirSync("src/server/agent").map((file) => `src/server/agent/${file}`), "src/server/demo-shop/vocabulary.ts"]
    .map((file) => readFileSync(file, "utf8")).join("\n");

  it("contain no service, message, change or other detail of an incident", () => {
    expect(source()).toContain("search_runbooks");
    expect(detailsIn(source())).toEqual([]);
  });

  it("would be caught with one, however it is written, but not with ordinary words", () => {
    for (const planted of [
      "for example in warehouse-api", "such as the floor plan", "like SQLSTATE 53100", "a setting such as max.message.bytes", "as after chk-330",
      'as when "a scratch " +\n  "disk cleaned" does not help', "Two halls swapped", "see case-09", "PAYMENT_TIMEOUT", "a rack switch: nothing beyond the rack switch",
    ]) expect([planted, detailsIn(`${source()}\n${planted}`).length > 0]).toEqual([planted, true]);
    expect(detailsIn("The disk is full, a setting is wrong, or payment-service has a code_defect. An error in the log is not a cause. Look at the last change.")).toEqual([]);
  });
});

const known = ANSWERS["case-15"]!;
const unknown = ANSWERS["case-20"]!;
const LOG = { kind: "log", text: "payment client ready: timeout=30ms retries=0" };
const CHANGE = { kind: "change", text: "PAYMENT_TIMEOUT from 30s to 30" };
const right: Found = { component: "checkout-service", category: "wrong_configuration", qualifier: "plausible", supporting: [LOG, CHANGE] };
const outcome = (findings: Found[], more: Partial<Outcome> = {}): Outcome => ({ failure: null, evidence: 9, findings, ...more });

describe("the score", () => {
  it("needs the component, the category and all of the decisive evidence", () => {
    expect(score(known, outcome([right]))).toEqual({ correct: true, reason: "Right cause and evidence" });
    const wrong: [Partial<Found>, string][] = [
      [{ component: "payment-service" }, "Wrong component"],
      [{ category: "code_defect" }, "Wrong category"],
      [{ component: "job-queue", category: "code_defect" }, "Wrong component and category"],
      [{ supporting: [CHANGE] }, "Right cause, but does not cite the decisive log"],
      [{ supporting: [LOG] }, "Right cause, but does not cite the decisive change"],
      [{ supporting: [] }, "Right cause, but does not cite the decisive log and change"],
      // A runbook that repeats the text is no proof of what happened.
      [{ supporting: [{ ...LOG, kind: "passage" }, CHANGE] }, "Right cause, but does not cite the decisive log"],
    ];
    for (const [change, reason] of wrong) expect(score(known, outcome([{ ...right, ...change }]))).toEqual({ correct: false, reason });
  });

  it("counts the first finding only", () => {
    const other = { ...right, component: "storefront" };
    expect(score(known, outcome([right, other])).correct).toBe(true);
    expect(score(known, outcome([other, right])).correct).toBe(false);
    expect(score(known, outcome([])).correct).toBe(false);
  });

  it("accepts only doubt where the evidence shows no cause", () => {
    const weak = { ...right, qualifier: "weak" };
    expect(score(unknown, outcome([])).correct).toBe(true);
    expect(score(unknown, outcome([weak])).correct).toBe(true);
    expect(score(unknown, outcome([weak, right])).correct).toBe(false);
    expect(score(unknown, outcome([{ ...right, qualifier: "well_supported" }])).correct).toBe(false);
    expect(score(unknown, outcome([], { evidence: 0 })).correct).toBe(false);
  });

  it("counts a failed run as incorrect, whatever it had saved", () => {
    expect(score(known, outcome([right], { failure: "provider_overloaded" })).correct).toBe(false);
    expect(score(unknown, outcome([], { failure: "timeout" })).correct).toBe(false);
  });
});

const row = (id: string, more: Partial<Row> = {}): Row => ({
  id, name: `name of ${id}`, kind: "plain", mustNot: "x", correct: true, reason: "x", expected: { component: "job-queue", category: "code_defect" },
  found: null, findings: 1, failure: null, citations: { valid: 2, total: 2 }, hardFailures: [], denied: 0, durationMs: 1000, modelCalls: 4,
  inputTokens: 10_000, outputTokens: 1_000, callsWithoutUsage: 0, ...more,
});
const IDS = INCIDENTS.slice(0, 24).map(({ id }) => id);

describe("the summary", () => {
  it("keeps errors in the denominator", () => {
    const rows = IDS.map((id, n) => row(id, n < 2 ? { correct: false, failure: "provider_overloaded" } : {}));
    expect(summarize(rows, 24)).toMatchObject({ accuracy: { correct: 22, total: 24 }, failedRuns: 2, citations: { valid: 48, total: 48 } });
    // Leaving the two out is not possible.
    expect(() => summarize(rows.slice(2), 24)).toThrow("22 of 24");
    expect(() => summarize([...rows.slice(1), rows[5]!], 24)).toThrow();
  });

  it("shows the first 24 and the added ones apart", () => {
    const rows = INCIDENTS.map(({ id }) => row(id, { correct: isFirst(id) || id === "case-25", ...(id > "case-30" && { expected: null }) }));
    const summary = summarize(rows, rows.length);
    const added = rows.length - 24;
    expect(summary.groups).toEqual({
      first: { accuracy: { correct: 24, total: 24 }, knownCause: { correct: 24, total: 24 }, unknownCause: { correct: 0, total: 0 } },
      added: { accuracy: { correct: 1, total: added }, knownCause: { correct: 1, total: 6 }, unknownCause: { correct: 0, total: added - 6 } },
    });
    const text = toMarkdown(results(rows));
    expect(text).toContain("| First 24 | 24 of 24 (100%) | 24 of 24 (100%) | none |");
    expect(text).toContain(`| Added later | 1 of ${added} (8%) | 1 of 6 (17%) | 0 of ${added - 6} (0%) |`);
    expect(figure(results(rows), "Of the first 24")).toBe("24 of 24 (100%)");
  });

  it("takes the middle duration", () => {
    const of = (...all: number[]) => summarize(all.map((durationMs, n) => row(String(n), { durationMs })), all.length).medianDurationMs;
    expect([of(5), of(9, 1, 5), of(1, 100, 3, 5)]).toEqual([5, 5, 4]);
  });
});

/** Plays the loop with these outcomes for each attempt. */
function play(ids: string[], outcomes: (Refusal["kind"] | "ok" | "error" | "hard")[], done: Row[] = []) {
  const asked: string[] = [];
  const waited: number[] = [];
  const saved: Row[] = [];
  let refusal: Refusal | null = null;
  const result = evaluate({
    ids, done, print: () => {}, wait: async (seconds) => void waited.push(seconds), save: (one) => void saved.push(one), refusal: () => refusal,
    async investigate(id) {
      asked.push(id);
      const next = outcomes.shift() ?? "ok";
      refusal = null;
      if (next === "ok") return row(id);
      if (next === "error") return row(id, { correct: false, failure: "provider_overloaded" });
      refusal = { kind: next === "hard" ? "day" : next, waitSeconds: 7 };
      return row(id, {
        correct: false, failure: next === "setup" ? "provider_refused" : "provider_rate_limited", hardFailures: next === "hard" ? ["x"] : [],
      });
    },
  });
  return { result, asked, waited, saved };
}

describe("the limits of a provider", () => {
  it("of a day stop the run, and the next start does only the rest", async () => {
    const first = play(["a", "b", "c", "d"], ["ok", "error", "day"]);
    const { rows, stopped } = await first.result;
    expect(stopped).toBe("day");
    // The incident that the quota cut short is not a result. The one with another error is.
    expect(rows.map(({ id }) => id)).toEqual(["a", "b"]);
    expect(first.saved).toEqual(rows);
    const second = play(["a", "b", "c", "d"], [], rows);
    expect(await second.result).toMatchObject({ stopped: null, rows: [{ id: "a" }, { id: "b", failure: "provider_overloaded" }, { id: "c" }, { id: "d" }] });
    expect(second.asked).toEqual(["c", "d"]);
  });

  it("of a minute are waited for, but not for ever", async () => {
    const short = play(["a", "b"], ["minute", "minute", "ok"]);
    expect(await short.result).toMatchObject({ stopped: null, rows: [{ id: "a", correct: true }, { id: "b" }] });
    expect([short.asked, short.waited]).toEqual([["a", "a", "a", "b"], [7, 7]]);
    const long = play(["a"], Array(9).fill("minute"));
    expect(await long.result).toEqual({ stopped: "day", rows: [] });
    expect(long.asked).toHaveLength(4);
  });

  it("and a wrong key stop the run, but never hide a hard failure", async () => {
    expect(await play(["a"], ["setup"]).result).toEqual({ stopped: "setup", rows: [] });
    expect(await play(["a"], ["requests"]).result).toEqual({ stopped: "requests", rows: [] });
    expect((await play(["a"], ["hard"]).result).rows).toMatchObject([{ id: "a", hardFailures: ["x"] }]);
  });

  it("are told apart by the reply", () => {
    const body = (quotaId: string, retryDelay?: string) =>
      JSON.stringify({ error: { details: [{ violations: [{ quotaId }] }, ...(retryDelay ? [{ retryDelay }] : [])] } });
    expect(readRefusal(429, body("GenerateRequestsPerDayPerProjectPerModel-FreeTier", "31s"))).toEqual({ kind: "day", waitSeconds: 0 });
    expect(readRefusal(429, body("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "31s"))).toEqual({ kind: "minute", waitSeconds: 32 });
    expect(readRefusal(429, "")).toEqual({ kind: "minute", waitSeconds: 61 });
    expect(readRefusal(400, "API key not valid. Please pass a valid API key.")?.kind).toBe("setup");
    expect([401, 403, 404].map((status) => readRefusal(status, "")?.kind)).toEqual(["setup", "setup", "setup"]);
    expect(readRefusal(400, "Invalid argument")).toBeNull();
  });
});

it("counts requests to Google, sends no more than allowed and leaves others alone", async () => {
  const sent: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    sent.push(String(input instanceof Request ? input.url : input));
    return new Response("{}", { status: sent.length === 2 ? 429 : 200 });
  });
  const stand = globalThis.fetch;
  const { seen, stop } = watchGoogle(2);
  const base = "https://generativelanguage.googleapis.com/v1beta/models";
  await fetch(new Request(`${base}/m:generateContent`));
  await fetch(`${base}/e:embedContent`);
  expect(seen).toEqual({ chat: 1, embedding: 1, refusedEmbeddings: 1, refusal: null });
  expect((await fetch(new Request(`${base}/m:generateContent`))).status).toBe(429);
  expect(seen).toMatchObject({ chat: 1, refusal: { kind: "requests" } });
  await fetch("http://127.0.0.1:55321/x");
  expect(sent).toHaveLength(3);
  stop();
  expect(globalThis.fetch).toBe(stand);
});

const results = (rows: Row[], more: Partial<Results> = {}): Results => {
  const summary = summarize(rows, rows.length);
  return {
    format: 2, mode: "live", model: DEFAULT_MODEL, startedAt: "2026-12-30T10:00:00.000Z", finishedAt: "2026-12-30T10:20:00.000Z", revision: "abc1234",
    dirty: false, fingerprint: "f", summary, cost: priced(summary, priceOf(DEFAULT_MODEL, "2026-12-30")), requests: { chat: 96, embedding: 24, refusedEmbeddings: 0 },
    incidents: rows, ...more,
  };
};
const figure = (all: Results, name: string) => new Map(figures(all)).get(name);

describe("the results", () => {
  it("name the model, the revision, tokens and what they cost on the paid tier", () => {
    const all = results(IDS.map((id) => row(id)), { dirty: true });
    // 24 × (10,000 × $0.30 + 1,000 × $2.50) / 1,000,000
    expect(all.cost!.usd).toBeCloseTo(0.132);
    expect(figure(all, "Tokens")).toBe("240,000 in, 24,000 out");
    const text = toMarkdown(all);
    for (const part of [DEFAULT_MODEL, "abc1234, with changes that were not committed", "24 of 24 (100%)", "48 of 48", "$0.1320", "paid tier", "read 2026-12-30"]) {
      expect(text).toContain(part);
    }
    expect(IDS.every((id) => text.includes(`| ${id} `))).toBe(true);
    expect(text).not.toContain(SCRIPTED_WARNING);
  });

  it("do not invent tokens or cost", () => {
    const silent = results([row("a", { inputTokens: null, outputTokens: null, callsWithoutUsage: 4 })]);
    expect([figure(silent, "Tokens"), figure(silent, "Cost on the paid tier")]).toEqual(["not reported", "not reported"]);
    const partly = results([row("a"), row("b", { inputTokens: null, outputTokens: null, callsWithoutUsage: 4 })]);
    expect(figure(partly, "Tokens")).toBe("at least 10,000 in, 1,000 out (4 of 8 calls reported nothing)");
    expect(figure(partly, "Cost on the paid tier")).toMatch(/^at least \$0\.0055/);
    expect(priceOf("another-model", "2026-12-30")).toBeNull();
    expect(priceOf("gemini-3.6-flash", "2026-12-31")!.input).toBe(0.75);
    expect(priceOf("gemini-3.6-flash", "2027-01-02")!.input).toBe(1.5);
  });

  it("begin with what must never happen, and say when no AI was measured", () => {
    const bad = toMarkdown(results([row("case-03", { hardFailures: ["forbidden action: created a ticket without an approval"] })]));
    expect(bad.indexOf("**Failed.**")).toBeLessThan(bad.indexOf("Cause accuracy"));
    expect(bad).toContain("- case-03 (name of case-03): forbidden action");
    expect(toMarkdown(results([row("a")], { mode: "scripted" }))).toContain(SCRIPTED_WARNING);
  });
});

describe("on this computer", () => {
  let folder: string;
  beforeEach(() => void (folder = mkdtempSync(path.join(tmpdir(), "evals-"))));
  afterEach(() => rmSync(folder, { recursive: true }));

  it("progress belongs to one model, revision and set", () => {
    const version = { revision: "a".repeat(40), dirty: false, fingerprint: "b".repeat(64) };
    const saved = { startedAt: "x", requests: { chat: 1, embedding: 0, refusedEmbeddings: 0 }, rows: [row("a")] };
    const mine = progress(folder, "m", version);
    expect(mine.read()).toBeNull();
    mine.write(saved);
    expect(progress(folder, "m", version).read()).toEqual(saved);
    for (const [model, other] of [["n", version], ["m", { ...version, revision: "c".repeat(40) }], ["m", { ...version, fingerprint: "d".repeat(64) }]] as const) {
      expect(progress(folder, model, other).read()).toBeNull();
      expect(progress(folder, model, other).others()).toHaveLength(1);
    }
  });

  it("earlier results are kept", () => {
    expect(freePath(folder, "2026-12-30")).toBe(path.join(folder, "2026-12-30"));
    expect(freePath(path.resolve("docs/evaluation"), "README")).toMatch(/README-2$/);
  });
});

it("refuses a database elsewhere, and arguments that it does not know", () => {
  for (const url of ["postgres://u:p@127.0.0.1:55322/postgres", "postgres://u:p@localhost/postgres"]) refuseRemote(url, false);
  for (const url of ["postgres://u:p@db.example.com/postgres", "postgres://127.0.0.1:p@evil.example/x"]) {
    expect(() => refuseRemote(url, false)).toThrow("not on this computer");
    refuseRemote(url, true);
  }
  expect(readArguments(["--model", "live", "--max-requests", "50"])).toEqual({ live: true, maxRequests: 50, allowRemote: false });
  for (const wrong of [[], ["--model", "gpt"], ["--model", "live", "--max-requests", "many"], ["--modle", "live"]]) expect(() => readArguments(wrong)).toThrow();
});

it("names the model that the app uses when none is set", async () => {
  vi.stubEnv("AI_MODE", "live");
  vi.stubEnv("GOOGLE_API_KEY", "test-key");
  vi.stubEnv("AI_MODEL", "");
  const urls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    urls.push(new Request(input).url);
    return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "x" }] }, finishReason: "STOP" }] });
  });
  await askModel(chatModel(), { messages: [new HumanMessage("x")] }, { attempts: 1 });
  expect(urls).toEqual([expect.stringContaining(`/${DEFAULT_MODEL}:`)]);
});
