import { randomUUID } from "node:crypto";
import { MemorySaver } from "@langchain/langgraph";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ChatRequest } from "@/server/ai/chat";
import type { AgentEvent } from "@/server/agent/events";
import { QUALIFIERS } from "@/server/agent/findings";
import { investigate, threadId, type InvestigateOptions } from "@/server/agent/investigate";
import { postgresStore, writeAlone } from "@/server/agent/store";
import { ChatError } from "@/server/ai/chat";
import { pool } from "@/server/db/privileged";
import { ANSWERS } from "@/server/demo-shop/answers";
import { SCENARIOS } from "@/server/demo-shop/scenarios";
import { CAUSE_CATEGORIES, COMPONENTS } from "@/server/demo-shop/vocabulary";
import { storeBatch } from "@/server/intake/intake";
import { addDocument } from "../knowledge/helpers";
import {
  answerProposal, conclude, done, everything, failingRun, finding, labelOf, newRun, newWorkspace, removeWorkspaces, savedFor, scenarioRun,
  scripted, searches, storingEmit, textOf, ticket, type TestRun,
} from "./helpers";

afterAll(removeWorkspaces);

const start = (run: TestRun, options: Partial<InvestigateOptions> = {}) =>
  investigate({
    workspaceId: run.workspaceId, runId: run.runId, checkpointer: new MemorySaver(), write: writeAlone(run.runId),
    emit: storingEmit(run.runId), ...options,
  });

/** To the end: the proposal is approved. */
async function toTheEnd(run: TestRun, options: Partial<InvestigateOptions> = {}) {
  const same = { checkpointer: new MemorySaver(), ...options };
  const paused = await start(run, same);
  expect(paused.status).toBe("waiting");
  await answerProposal(run.runId);
  return start(run, same);
}

const poolFinding = (request: ChatRequest) =>
  conclude(finding({
    supporting: [labelOf(request, "total=4 idle=0 waiting=37"), labelOf(request, "DB_POOL_MAX from 20 to 4")],
  }));

it("explains the payment failure with evidence from a log and a change", async () => {
  const run = await scenarioRun("payment-service");
  const { model, requests } = scripted(everything, done, poolFinding, () => ticket("Set it back to 20 [L1]."));
  const result = await toTheEnd(run, { model });
  expect(result).toMatchObject({ status: "finished", partial: false, notices: [] });

  const { findings, evidence, events, run: stored } = await savedFor(run);
  expect(findings).toHaveLength(1);
  const [found] = findings;
  expect(COMPONENTS).toContain(found.component);
  expect(Object.keys(CAUSE_CATEGORIES)).toContain(found.cause_category);
  expect(Object.keys(QUALIFIERS)).toContain(found.qualifier);
  expect(found.next_check).toBe("Restore the pool size.");
  expect(found.cites).toEqual([
    expect.objectContaining({ relation: "supports", kind: "change", snapshot: "Set DB_POOL_MAX from 20 to 4 to match the staging template" }),
    expect.objectContaining({ relation: "supports", kind: "log", snapshot: expect.stringContaining("total=4 idle=0 waiting=37") }),
  ]);
  expect(new Set(evidence.map((item) => item.kind))).toEqual(new Set(["log", "change", "passage"]));
  expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
  expect(events.filter((event) => event.type === "step_finished").map((event) => event.data.step)).toEqual(
    ["collect", "use_tools", "collect", "analyse", "validate_citations", "propose_ticket", "create_ticket", "finish"]);
  // Status, segment and lease belong to the run lifecycle.
  expect(stored).toMatchObject({ status: "queued", segment: 0, model_calls: 4, input_tokens: 400, output_tokens: 40, calls_without_usage: 0 });

  // Neither the scenario's key and name, nor any ID of ours, is shown to the model.
  const shown = requests.map((request) => JSON.stringify([textOf(request.messages), request.tools])).join("\n");
  for (const hidden of [...Object.values(run), "demo:", "Payments", "Break the payment service", "Shoppers cannot pay"]) {
    expect(shown).not.toContain(hidden);
  }
});

describe.each(SCENARIOS.map((scenario) => scenario.key))("the recorded model on %s", (key) => {
  it("finds the labelled cause from the evidence alone", async () => {
    vi.stubEnv("AI_MODE", "recorded");
    const run = await scenarioRun(key);
    expect(await toTheEnd(run)).toMatchObject({ status: "finished", partial: false });
    const { findings, run: stored, proposals, tickets } = await savedFor(run);
    expect(proposals[0].title).toMatch(new RegExp(`^Fix ${ANSWERS[key].component}: `));
    expect(proposals[0].body).toMatch(/\[[LC]\d+(?:, [LC]\d+)?\]\n\nDo first: .*\n\nEvidence:\n- [CL]\d+: [^]*\n\nIncident #1: Repeated errors in [\w-]+$/);
    expect(tickets).toMatchObject([{ number: 1, title: proposals[0].title, body: proposals[0].body, status: "open", position: 1, version: 1 }]);
    const { component, causeCategory, decisiveEvidence } = ANSWERS[key];
    expect(findings[0]).toMatchObject({ component, cause_category: causeCategory });
    const cited = JSON.stringify(findings[0].cites);
    for (const text of Object.values(decisiveEvidence)) expect(cited).toContain(text);
    // Not reported, which is not the same as zero.
    expect(stored).toMatchObject({ input_tokens: null, output_tokens: null, calls_without_usage: stored.model_calls });
  });
});

const naming = (...labels: string[]) => ({ supporting: labels, fault_evidence: labels.map((label) => ({ label, shows: "The fault" })) });

it.each(["well_supported", "plausible"])("saves a %s finding as weak when only errors support it, and proposes no ticket", async (qualifier) => {
  const run = await failingRun("web", { logs: [{ message: "Cache is cold" }], changes: [{}] });
  const { model, requests } = scripted(everything, done, (request) => conclude(
    finding({ qualifier, ...naming(labelOf(request, "Request 1 failed"), labelOf(request, "Request 2 failed")) })));
  expect((await start(run, { model })).status).toBe("finished");
  // None for a ticket.
  expect(requests).toHaveLength(3);
  const { findings, events, proposals } = await savedFor(run);
  expect(findings).toMatchObject([{ qualifier: "weak", explanation: expect.stringContaining("not the fault behind them") }]);
  expect(events.find((event) => event.type === "finding")!.data.qualifier).toBe("weak");
  expect(proposals).toEqual([]);
});

it.each(["well_supported", "plausible"])("keeps a finding %s when other evidence shows the fault, and proposes a ticket", async (qualifier) => {
  const run = await scenarioRun("payment-service");
  const { model } = scripted(everything, done, (request) => conclude(finding({
    qualifier, ...naming(labelOf(request, "total=4 idle=0 waiting=37")), supporting: [labelOf(request, "timeout acquiring a client")] })));
  expect((await start(run, { model })).status).toBe("waiting");
  const { findings, proposals } = await savedFor(run);
  expect(findings).toMatchObject([{ qualifier, explanation: "Requests wait for a connection." }]);
  expect(JSON.stringify(findings[0].cites)).toContain("total=4 idle=0 waiting=37");
  expect(proposals).toHaveLength(1);
});

it("says so when no runbook matches, and cites none", async () => {
  const run = await scenarioRun("payment-service");
  const { model } = scripted(
    () => searches({ name: "search_logs", args: {} }, { name: "list_changes", args: {} }, { name: "search_runbooks", args: { query: "zzqxv" } }),
    done, poolFinding);
  const { notices } = await start(run, { model });
  expect(notices).toEqual([{ code: "no_runbook", message: "No runbook evidence found" }]);
  const { findings, run: stored, events, evidence } = await savedFor(run);
  expect(stored.notices).toEqual(notices);
  expect(events).toContainEqual(expect.objectContaining({ type: "warning", data: notices[0] }));
  expect(evidence.filter((item) => item.kind === "passage")).toEqual([]);
  expect(findings[0].cites.map((cite: { kind: string }) => cite.kind)).not.toContain("passage");
});

it("masks secrets in documents before the model reads them", async () => {
  const run = await failingRun("web");
  await addDocument(run.workspaceId, "Zebra access: password=hunter22");
  const { model, requests } = scripted(() => searches({ name: "search_runbooks", args: { query: "zebra" } }), done, () => conclude());
  await start(run, { model });
  expect((await savedFor(run)).evidence).toMatchObject([{ kind: "passage", snapshot: "Zebra access: password=[masked]" }]);
  expect(textOf(requests.at(-1)!.messages)).not.toContain("hunter22");
});

describe("repeating a step", () => {
  /** A run that uses every kind of step, with a refused tool and a corrected finding. */
  function answers() {
    const { model } = scripted(
      everything,
      () => searches({ name: "search_logs", args: { minimum_level: "error" } }, { name: "find_earlier_incidents", args: {} }, { name: "close_incident", args: {} }),
      done, () => conclude(finding({ supporting: ["L99"] })), poolFinding,
      () => ticket("Set it back to 20 [L1]."));
    // By question, not by turn: a repeated step asks the same question again.
    const known = new Map<string, ReturnType<typeof model.ask>>();
    return {
      ask(request: ChatRequest) {
        const question = textOf(request.messages);
        if (!known.has(question)) known.set(question, model.ask(request));
        return known.get(question)!;
      },
    };
  }
  /** The server stops after everything of this step was saved, except that the step is done. */
  const stopIn = (step: number) => (event: AgentEvent) => event.key === `step:${step}:finished`;
  const STEPS = ["collect", "use_tools", "collect", "use_tools", "collect", "analyse", "validate_citations", "analyse", "validate_citations",
    "propose_ticket", "create_ticket", "finish"];

  it.each(STEPS.map((step, index) => [index + 1, step]))("%i, %s, leaves the same as running it once", async (number) => {
    const once = await scenarioRun("payment-service");
    await toTheEnd(once, { model: answers() });
    const expected = await savedFor(once);
    expect(expected.events.filter((event) => event.type === "step_finished").map((event) => event.data.step)).toEqual(STEPS);
    expect(expected.calls.map((call) => call.status)).toEqual(["ok", "ok", "ok", "ok", "ok", "denied"]);

    const twice = await scenarioRun("payment-service");
    const same = { model: answers(), checkpointer: new MemorySaver() };
    const stopping = { ...same, emit: storingEmit(twice.runId, stopIn(number as number)) };
    // After the pause for the last two.
    if ((number as number) > STEPS.indexOf("create_ticket")) {
      expect((await start(twice, stopping)).status).toBe("waiting");
      await answerProposal(twice.runId);
    }
    await expect(start(twice, stopping)).rejects.toThrow("server stopped");
    await start(twice, same);
    await answerProposal(twice.runId);
    expect((await start(twice, same)).status).toBe("finished");
    expect(await savedFor(twice)).toEqual(expected);
    // And a finished run does nothing more.
    await start(twice, same);
    expect(await savedFor(twice)).toEqual(expected);
  });

  it("keeps every label, even when new logs arrive in between", async () => {
    const run = await scenarioRun("payment-service");
    const same = { model: answers(), checkpointer: new MemorySaver() };
    await expect(start(run, { ...same, emit: storingEmit(run.runId, stopIn(2)) })).rejects.toThrow("server stopped");
    const before = await savedFor(run);
    await storeBatch(pool(), run.projectId, {
      batchId: randomUUID(),
      logs: Array.from({ length: 3 }, () => ({
        timestamp: new Date(Date.now() - 300_000).toISOString(), level: "error", service: "payment-service", message: "Arrived late",
      })),
    });
    await start(run, same);
    const after = await savedFor(run);
    expect(after.calls.slice(0, 3)).toEqual(before.calls);
    // The second search did see the new logs, under new labels.
    expect(after.evidence.length).toBe(before.evidence.length + 3);
    expect(after.evidence).toEqual(expect.arrayContaining(before.evidence));
    expect(after.findings[0].cites[1].snapshot).toContain("total=4 idle=0 waiting=37");
  });
});

describe("a run", () => {
  it("stops between steps when asked, and continues from there", async () => {
    const run = await scenarioRun("payment-service");
    const { model, requests } = scripted(everything, done, poolFinding);
    const checkpointer = new MemorySaver();
    let steps = 0;
    expect(await start(run, { model, checkpointer, shouldStop: () => ++steps > 2 })).toMatchObject({ status: "stopped", usage: { calls: 1 } });
    expect(requests).toHaveLength(1);
    // The fourth is for the ticket.
    expect(await start(run, { model, checkpointer })).toMatchObject({ status: "waiting", usage: { calls: 4 } });
    expect(requests).toHaveLength(4);
    // Asked again while it waits, nothing happens.
    expect(await start(run, { model, checkpointer })).toMatchObject({ status: "waiting", usage: { calls: 4 } });
    expect(requests).toHaveLength(4);
  });

  it("can be cancelled in the middle of a request", async () => {
    const run = await scenarioRun("payment-service");
    const { model } = scripted(everything, () => new Promise(() => {}));
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 1_000);
    expect(await start(run, { model, signal: cancel.signal })).toMatchObject({ status: "stopped" });
    expect((await savedFor(run)).evidence.length).toBeGreaterThan(20);
  });

  it("fails with a typed error when the provider gives up, and keeps its evidence and count", async () => {
    const run = await scenarioRun("payment-service");
    const { model } = scripted(everything, () => new ChatError("overloaded"));
    await expect(start(run, { model, timing: { attemptMs: 1_000, pausesMs: [1, 1] } }))
      .rejects.toMatchObject({ name: "ChatError", code: "overloaded", calls: 3 });
    const saved = await savedFor(run);
    expect(saved.evidence.length).toBeGreaterThan(20);
    expect(saved.run).toMatchObject({ model_calls: 4, status: "queued" });
  });

  it("saves neither the step nor anything after it once another server took over", async () => {
    const run = await scenarioRun("payment-service");
    const { model } = scripted(everything, done, poolFinding);
    const checkpointer = new MemorySaver();
    let writes = 0;
    const lost = new Error("lease lost");
    // Stands in for the check of T-008.
    const write: InvestigateOptions["write"] = (work) => {
      if (++writes > 6) throw lost;
      return writeAlone(run.runId)(work);
    };
    await expect(start(run, { model, checkpointer, write })).rejects.toBe(lost);
    const saved = await savedFor(run);
    expect(saved.calls.length).toBeLessThan(3);
    expect(saved.findings).toEqual([]);
    const { checkpoint } = (await checkpointer.getTuple({ configurable: { thread_id: threadId(run.workspaceId, run.runId) } }))!;
    expect(checkpoint.channel_values).toMatchObject({ steps: 1 });
  });

  it("is refused for another workspace, and for a real project without AI use", async () => {
    const run = await failingRun("web", {}, "real");
    const other = await newWorkspace();
    const { model, requests } = scripted(done);
    await expect(start({ ...run, workspaceId: other.workspaceId }, { model })).rejects.toMatchObject({ code: "run_not_found" });
    await pool().query("update public.projects set ai_allowed = false where id = $1", [run.projectId]);
    await expect(start(run, { model })).rejects.toMatchObject({ code: "ai_not_allowed" });
    expect(requests).toEqual([]);
  });

  it("chooses the components of a real project from its own services", async () => {
    const run = await failingRun("web", { logs: [{ service: "mailer", message: "ok" }], changes: [{ service: "database" }] }, "real");
    const { model, requests } = scripted(() => searches({ name: "search_logs", args: {} }), done, () => conclude(finding({ component: "mailer" })));
    await start(run, { model });
    // The analysis comes third, and the ticket after it.
    expect(JSON.stringify(requests[2]!.output)).toContain('"enum":["web","mailer","database","other"]');
    expect((await savedFor(run)).findings).toMatchObject([{ component: "mailer" }]);
  });
});

it("numbers events without gaps when many arrive at once, and stores each once", async () => {
  const run = await failingRun("web");
  const emit = storingEmit(run.runId);
  await Promise.all(Array.from({ length: 30 }, (_, n) =>
    emit({ key: `step:${n % 20}:started`, type: "step_started", data: { step: "collect" } })));
  const { events } = await savedFor(run);
  expect(events.map((event) => event.seq)).toEqual(Array.from({ length: 20 }, (_, n) => n + 1));
});

it("never gives two runs of one investigation the same label", async () => {
  const run = await scenarioRun("payment-service");
  await pool().query("update public.runs set status = 'failed' where id = $1", [run.runId]);
  const retry = await newRun(run.workspaceId, run.incidentId);
  const save = ({ runId, workspaceId, investigationId }: TestRun, n: number) =>
    postgresStore({ id: runId, workspaceId, investigationId }, writeAlone(runId)).saveCall(
      { callKey: `1.${n}`, attempt: 1, tool: "search_logs", arguments: {}, status: "ok", summary: "", durationMs: 0 },
      [{ kind: "log", source: `log:${n}`, locator: "web / error", snapshot: "x", at: null }]);
  await Promise.all(Array.from({ length: 10 }, (_, n) => save(n % 2 ? run : retry, n)));
  const labels = [...(await savedFor(run)).evidence, ...(await savedFor(retry)).evidence].map((item) => item.label);
  expect(labels.toSorted()).toEqual(Array.from({ length: 10 }, (_, n) => `L${n + 1}`).toSorted());
});
