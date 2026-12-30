import { AIMessage } from "@langchain/core/messages";
import { afterAll, describe, expect, it, vi, onTestFinished } from "vitest";
import { ChatError } from "@/server/ai/chat";
import { pool } from "@/server/db/privileged";
import { runEvents } from "@/server/runs/events";
import { advanceRun } from "@/server/runs/execute";
import { latestRun } from "@/server/runs/run";
import { everything, failingRun, newRun, removeWorkspaces, savedFor, scripted, type TestRun } from "../agent/helpers";
import { removeCreatedGuests, type Guest } from "../access/helpers";
import { as, decided, expireLease, failure, guest, owner, readRun, received, savedStates, started, stored, until } from "./helpers";

vi.mock("next/headers", async () => (await import("./helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("./helpers")).serverMock(original as () => Promise<object>));

afterAll(async () => {
  await removeWorkspaces();
  await removeCreatedGuests();
});

const eventsOf = async (runId: string) =>
  (await pool().query("select seq, type, data from public.run_events where run_id = $1 order by seq", [runId])).rows;
const runsOf = async (member: Guest) =>
  (await pool().query("select count(*)::int as n from public.runs where workspace_id = $1", [member.workspaceId])).rows[0].n;
/** For savedFor(). */
const ref = (member: Guest, runId: string) => ({ workspaceId: member.workspaceId, runId }) as TestRun;
/** A run that another server holds, for as long as the test lasts. */
async function heldRun(member: Guest) {
  const run = await newRun(member.workspaceId, await failure(member));
  await pool().query("update public.runs set status = 'running', segment = 1, lease_until = now() + interval '1 hour' where id = $1", [run.runId]);
  return run;
}
const addEvents = (runId: string, from: number, to: number) =>
  pool().query(
    "select private.add_run_event($1, 'test:' || n, 'step_started', jsonb_build_object('step', n)) from generate_series($2::int, $3::int) n",
    [runId, from, to]);

describe.concurrent("starting", () => {
  it("replies at once, and the first part then runs after the reply", async () => {
    const me = await owner();
    const incidentId = await failure(me);
    const before = performance.now();
    const reply = await as(me).start(incidentId);
    expect(performance.now() - before).toBeLessThan(1_000);
    expect(reply.status).toBe(202);
    const run = await reply.json();
    expect(run).toEqual({
      id: expect.any(String), incidentId, investigationId: expect.any(String), kind: "initial", status: "queued",
      createdAt: expect.stringMatching(/^\d{4}-.*Z$/), runsLeft: null,
    });
    expect(reply.headers.get("location")).toBe(`/api/runs/${run.id}`);
    expect((await stored(run.id)).segment).toBe(0);

    expect(as(me).scheduled()).toHaveLength(1);
    const opened = performance.now();
    void as(me).scheduled()[0]!();
    let firstStep = Infinity;
    const events = await received(await as(me).events(run.id), (event) => {
      if (event.event === "step_started") firstStep = Math.min(firstStep, performance.now() - opened);
      return false;
    });
    expect(firstStep).toBeLessThan(5_000);
    expect(events.map((event) => event.id)).toEqual(events.map((_, index) => index + 1));
    expect(events[0]).toMatchObject({ event: "run_status", data: { status: "running" } });
    expect(events.at(-1)).toEqual({ id: events.length, event: "run_status", data: { status: "waiting_approval" } });
    expect(await stored(run.id)).toMatchObject({ status: "waiting_approval", segment: 1, lease_until: null, finished_at: null });
    // The same after a decision: the reply comes first, and the rest of the run after it.
    await decided(me, run.id);
    expect(await stored(run.id)).toMatchObject({ status: "running", segment: 1 });
    await as(me).scheduled().at(-1)!();
    expect(await stored(run.id)).toMatchObject({ status: "completed", segment: 2, lease_until: null, finished_at: expect.any(Date) });
    expect(await savedStates(run.id)).toBe(0);
  });

  it("twice at once creates one run, and both replies name it", async () => {
    const me = await owner();
    const incidentId = await failure(me);
    const replies = await Promise.all(Array.from({ length: 4 }, () => as(me).start(incidentId)));
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 200, 200, 202]);
    const runs = await Promise.all(replies.map((reply) => reply.json()));
    expect(new Set(runs.map((run) => run.id)).size).toBe(1);
    expect(await runsOf(me)).toBe(1);
    // Only the new run is worked on.
    expect(as(me).scheduled()).toHaveLength(1);
  });

  it("marks an open incident as investigating, once, and leaves other states alone", async () => {
    const me = await owner();
    const run = await started(me);
    const incident = async () => (await pool().query(
      `select i.status, (select jsonb_agg(jsonb_build_object('details', e.details, 'actor', e.actor_id)) from public.incident_events e
                         where e.incident_id = i.id and e.kind = 'status_changed') as changes
       from public.incidents i where i.id = $1`, [run.incidentId])).rows[0];
    const changed = { status: "investigating", changes: [{ details: { from: "open", to: "investigating" }, actor: me.userId }] };
    expect(await incident()).toEqual(changed);
    await as(me).cancel(run.id);
    expect((await as(me).start(run.incidentId)).status).toBe(202);
    expect(await incident()).toEqual(changed);

    await pool().query("update public.incidents set status = 'resolved', resolved_at = now() where id = $1", [run.incidentId]);
    await pool().query("update public.runs set status = 'failed' where workspace_id = $1", [me.workspaceId]);
    expect((await as(me).start(run.incidentId)).status).toBe(202);
    expect((await incident()).status).toBe("resolved");
  });

  it("is refused for a closed incident", async () => {
    const me = await owner();
    const incidentId = await failure(me);
    await pool().query("update public.incidents set status = 'closed', closed_at = now() where id = $1", [incidentId]);
    const reply = await as(me).start(incidentId);
    expect(reply.status).toBe(409);
    expect(await reply.json()).toMatchObject({ code: "state_conflict" });
    expect(await runsOf(me)).toBe(0);
  });

  it.each([
    ["{", 400, "bad_request"], ['{"simulateFailure":"list_changes"}', 422, "validation"],
    ['{"workspaceId":"x"}', 422, "validation"], ['{"status":"completed"}', 422, "validation"], ["[]", 422, "validation"],
  ])("refuses the body %s", async (body, status, code) => {
    const me = await owner();
    const reply = await as(me).start(await failure(me), body);
    expect(reply.status).toBe(status);
    expect(await reply.json()).toMatchObject({ code });
    expect(await runsOf(me)).toBe(0);
  });

  it("and cancelling are refused from another site", async () => {
    const me = await owner();
    const run = await started(me);
    for (const reply of [await as(me).start(run.incidentId, undefined, { origin: "https://elsewhere.test" }),
      await as(me).cancel(run.id, { origin: "https://elsewhere.test" })]) {
      expect(reply.status).toBe(403);
      expect(await reply.json()).toMatchObject({ code: "forbidden" });
    }
    expect((await stored(run.id)).status).toBe("queued");
  });
});

describe.concurrent("a simulated failure", () => {
  it("records one failed and one successful attempt, and the run completes", async () => {
    const me = await owner();
    const run = await started(me, "payment-service", '{"simulateFailure":"search_logs"}');
    // The first server stops before the search, so this also proves that the choice is stored.
    await advanceRun({ workspaceId: me.workspaceId, runId: run.id }, { segmentMs: 0 });
    expect(await stored(run.id)).toMatchObject({ status: "running", segment: 1 });
    await received(await as(me).events(run.id));
    await decided(me, run.id);
    await received(await as(me).events(run.id));
    const result = await readRun(me, run.id);
    expect(result).toMatchObject({ status: "completed", partial: false, simulateFailure: "search_logs" });
    expect(result.toolCalls.filter((call) => call.tool === "search_logs").map(({ attempt, status }) => ({ attempt, status })))
      .toEqual([{ attempt: 1, status: "failed" }, { attempt: 2, status: "ok" }]);
    expect(result.findings).toHaveLength(1);
  });

  it("is refused for a real project", async () => {
    const { incidentId, workspaceId } = await failingRun("web", {}, "real");
    const me = await owner();
    await pool().query("delete from public.runs where workspace_id = $1", [workspaceId]);
    await pool().query("update public.memberships set workspace_id = $1 where user_id = $2", [workspaceId, me.userId]);
    const reply = await as(me).start(incidentId, '{"simulateFailure":"search_logs"}');
    expect(reply.status).toBe(422);
    expect(await reply.json()).toMatchObject({ code: "validation", errors: [{ field: "simulateFailure" }] });

    await pool().query("update public.projects set ai_allowed = false where workspace_id = $1", [workspaceId]);
    const off = await as(me).start(incidentId);
    expect(off.status).toBe(403);
    expect(await off.json()).toMatchObject({ code: "ai_not_allowed" });
    await pool().query("update public.projects set ai_allowed = true, ai_consent_provider = 'google' where workspace_id = $1", [workspaceId]);
    expect((await as(me).start(incidentId)).status).toBe(202);
  });
});

describe.concurrent("the event stream", () => {
  it("continues after the last event that the browser has, without gaps or repeats", async () => {
    const me = await owner();
    const run = await started(me);
    const all = await received(await as(me).events(run.id));
    expect(all.length).toBeGreaterThan(20);
    const rest = await received(await as(me).events(run.id, "7"));
    expect(rest[0]!.id).toBe(8);
    expect(rest).toEqual(all.slice(7));
    // Nothing is left, and the browser must not come back.
    const none = await as(me).events(run.id, String(all.length));
    expect(none.status).toBe(204);
  });

  it("follows a run while events arrive, however many", async () => {
    const me = await owner();
    const { runId } = await heldRun(me);
    await addEvents(runId, 1, 7);
    const reading = received(await as(me).events(runId, "7"), (event) => event.id === 460);
    await addEvents(runId, 8, 9);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await addEvents(runId, 10, 460);
    expect((await reading).map((event) => event.id)).toEqual(Array.from({ length: 453 }, (_, n) => n + 8));
    // Another server holds the run, so watching it did not take it over.
    expect((await stored(runId)).segment).toBe(1);
  });

  it("refuses a Last-Event-ID that is not a number", async () => {
    const me = await owner();
    const { runId } = await heldRun(me);
    for (const id of ["x", "-1", "1.5", "7; drop", "9999999999"]) {
      const reply = await as(me).events(runId, id);
      expect(reply.status, id).toBe(422);
      expect(await reply.json()).toMatchObject({ code: "validation" });
    }
  });

  it("stops asking the database when the browser leaves", async () => {
    const me = await owner();
    const left = await heldRun(me);
    // Not vi.spyOn: tests that run at the same time restore all spies, which would empty this count.
    const db = pool();
    const query = db.query;
    let asked = 0;
    db.query = function (this: unknown, ...args: unknown[]) {
      if (Array.isArray(args[1]) && args[1].includes(left.runId)) asked++;
      return Reflect.apply(query, db, args);
    } as typeof db.query;
    onTestFinished(() => void (db.query = query));
    const count = () => asked;
    const leaving = new AbortController();
    const [closed, aborted] = [await as(me).events(left.runId), await as(me).events(left.runId, undefined, leaving.signal)];
    const reader = closed.body!.getReader();
    await reader.read();
    void reader.read().catch(() => {});
    const other = aborted.body!.getReader();
    await other.read();
    const end = other.read();
    await until(() => count() >= 4);
    await reader.cancel();
    leaving.abort();
    expect((await end).done).toBe(true);
    const before = count();
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    expect(count()).toBe(before);
  });

  it("ends after its time, and when the demo expires", async () => {
    const me = await guest();
    const { runId } = await heldRun(me);
    await addEvents(runId, 1, 2);
    const signal = new AbortController().signal;
    // Not vi.fn: Vitest empties its count whenever another test starts, and these run at the same time.
    let advanced = 0;
    const advance = async () => void advanced++;
    const short = await runEvents(me, runId, null, { signal, advance, streamMs: 500 });
    expect(await received(short)).toHaveLength(2);

    const reading = received(await as(me).events(runId));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await pool().query("update public.workspaces set expires_at = now() where id = $1", [me.workspaceId]);
    await addEvents(runId, 3, 3);
    expect(await reading).toHaveLength(2);
    expect(advanced).toBe(0);
    expect((await as(me).events(runId)).status).toBe(401);
  });

  it("ends when the run waits for a decision", async () => {
    const me = await owner();
    const { runId } = await heldRun(me);
    await addEvents(runId, 1, 2);
    await pool().query("update public.runs set status = 'waiting_approval', lease_until = null where id = $1", [runId]);
    expect(await received(await as(me).events(runId))).toHaveLength(2);
    expect((await stored(runId)).segment).toBe(1);
  });
});

describe.concurrent("cancelling", () => {
  it("ends the run at once, and the server that works on it stops within seconds", async () => {
    const me = await owner();
    const run = await started(me);
    const { model, requests } = scripted(everything, () => new Promise<never>(() => {}));
    const working = advanceRun({ workspaceId: me.workspaceId, runId: run.id }, { model });
    await until(() => requests.length === 2);
    const watching = as(me).events(run.id).then((reply) => received(reply));

    const reply = await as(me).cancel(run.id);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ id: run.id, incidentId: run.incidentId, status: "cancelled" });
    const events = await eventsOf(run.id);
    expect(events.at(-1)).toMatchObject({ type: "run_status", data: { status: "cancelled" } });
    const saved = await savedFor(ref(me, run.id));

    const cancelled = performance.now();
    await working;
    expect(performance.now() - cancelled).toBeLessThan(6_000);
    expect((await watching).at(-1)).toMatchObject({ event: "run_status", data: { status: "cancelled" } });
    // Coming back does not wake it up.
    await received(await as(me).events(run.id));
    await advanceRun({ workspaceId: me.workspaceId, runId: run.id });
    expect(requests).toHaveLength(2);
    expect(await savedFor(ref(me, run.id))).toEqual(saved);
    expect(saved.evidence.length).toBeGreaterThan(20);
    expect(await savedStates(run.id)).toBe(0);

    const again = await as(me).cancel(run.id);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "state_conflict", current: { id: run.id, status: "cancelled" } });
  });

  it("keeps out an answer that arrives before the server has noticed", async () => {
    const me = await owner();
    const run = await started(me);
    let answer: (message: AIMessage) => void = () => {};
    const { model, requests } = scripted(everything, () => new Promise<AIMessage>((resolve) => (answer = resolve)));
    const working = advanceRun({ workspaceId: me.workspaceId, runId: run.id }, { model, renewMs: 600_000 });
    await until(() => requests.length === 2);
    await as(me).cancel(run.id);
    const saved = await savedFor(ref(me, run.id));
    answer(everything());
    await working;
    expect(await savedFor(ref(me, run.id))).toEqual(saved);
    expect(await savedStates(run.id)).toBe(0);
    expect(requests).toHaveLength(2);
  });

  it("works before the run has begun", async () => {
    const me = await owner();
    const run = await started(me);
    await as(me).cancel(run.id);
    await as(me).scheduled()[0]!();
    expect(await stored(run.id)).toMatchObject({ status: "cancelled", segment: 0 });
    expect((await eventsOf(run.id)).map((event) => event.data)).toEqual([{ status: "cancelled" }]);
  });
});

describe.concurrent("a run that fails", () => {
  it.each(["rate_limited", "overloaded"] as const)("because the provider is %s keeps its evidence and says why", async (code) => {
    const me = await owner();
    const run = await started(me);
    const { model, requests } = scripted(everything, () => new ChatError(code));
    await advanceRun({ workspaceId: me.workspaceId, runId: run.id }, { model, timing: { attemptMs: 1_000, pausesMs: [1, 1] } });
    expect(requests).toHaveLength(4);
    const result = await readRun(me, run.id);
    const failed = { code: `provider_${code}`, message: expect.stringMatching(/^The AI provider .* Try again/) };
    expect(result).toMatchObject({ status: "failed", failure: failed, finishedAt: expect.any(String), usage: { modelCalls: 4 } });
    expect(result.evidence.length).toBeGreaterThan(20);
    const events = await received(await as(me).events(run.id));
    expect(events.at(-1)).toMatchObject({ event: "run_status", data: { status: "failed", failure: failed } });
    expect(await savedStates(run.id)).toBe(0);
  });

  it("for an unknown reason is tried again after a pause, but not for ever", async () => {
    const me = await owner();
    const run = await started(me);
    const ref = { workspaceId: me.workspaceId, runId: run.id };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await advanceRun(ref, { tools: {} as never });
    log.mockRestore();
    const after = await stored(run.id);
    expect(after).toMatchObject({ status: "running", segment: 1 });
    expect(after.lease_until.getTime()).toBeGreaterThan(Date.now() + 2_000);
    await advanceRun(ref);
    expect((await stored(run.id)).segment).toBe(1);

    await pool().query("update public.runs set segment = 20 where id = $1", [run.id]);
    await expireLease(run.id);
    const events = await received(await as(me).events(run.id));
    expect(events.at(-1)!.data).toEqual({ status: "failed", failure: { code: "internal", message: expect.any(String) } });
  });
});

it("shows only what the contract names", async () => {
  const me = await owner();
  const run = await started(me);
  await received(await as(me).events(run.id));
  expect(await readRun(me, run.id)).toMatchObject({ status: "waiting_approval", proposal: { status: "pending", decision: null, ticket: null } });
  await decided(me, run.id);
  await received(await as(me).events(run.id));
  const result = await readRun(me, run.id);
  expect(Object.keys(result).sort()).toEqual([
    "answer", "createdAt", "evidence", "failure", "findings", "finishedAt", "id", "incidentId", "investigationId", "kind", "notices",
    "partial", "proposal", "question", "simulateFailure", "startedAt", "status", "toolCalls", "usage",
  ]);
  expect(result).toMatchObject({ question: null, answer: null });
  expect(result.usage).toEqual({ modelCalls: 5, inputTokens: null, outputTokens: null, complete: false });
  const known = new Map(result.evidence.map((item) => [item.id, item]));
  for (const cited of result.findings[0]!.citations) expect(known.get(cited.evidenceId)).toMatchObject({ label: cited.label });
  expect(Object.keys(result.evidence[0]!).sort()).toEqual(["id", "kind", "label", "locator", "occurredAt", "snapshot"]);
  expect(result.toolCalls.map((call) => call.tool)).toEqual(["search_logs", "list_changes", "find_earlier_incidents", "search_runbooks"]);
  for (const call of result.toolCalls) for (const id of call.evidenceIds) expect(known.has(id)).toBe(true);

  await as(me).start(run.incidentId);
  const latest = await latestRun(me.workspaceId, run.incidentId);
  expect(latest).toMatchObject({ incidentId: run.incidentId, status: "queued" });
  expect(latest!.id).not.toBe(run.id);
});
