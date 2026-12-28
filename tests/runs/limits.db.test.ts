import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatError, type ChatFailure } from "@/server/ai/chat";
import * as embeddings from "@/server/ai/embeddings";
import { recordedChat } from "@/server/ai/recorded-chat";
import { pool } from "@/server/db/privileged";
import { advanceRun } from "@/server/runs/execute";
import { AIMessage } from "@langchain/core/messages";
import { done, everything, savedFor, scripted, type TestRun } from "../agent/helpers";
import { removeCreatedGuests, type Guest } from "../access/helpers";
import { fakeGoogle } from "../knowledge/helpers";
import { as, asked, borrowDailyCount, failure, guest, investigated, owner, readRun, received, runsToday, setRunsToday, started, stored } from "./helpers";

vi.mock("next/headers", async () => (await import("./helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("./helpers")).serverMock(original as () => Promise<object>));

let giveBack: () => Promise<void>;
beforeAll(async () => {
  giveBack = await borrowDailyCount();
});
beforeEach(async () => {
  vi.stubEnv("GUEST_RUNS_PER_DAY", undefined);
  vi.stubEnv("GUEST_RUNS_ENABLED", "on");
  await setRunsToday(0);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await giveBack();
  await removeCreatedGuests();
});

const SERVICES = ["payment-service", "sign-in", "product-images", "order-jobs"];
const left = async (member: Guest) => (await (await as(member).session()).json()).runsLeft;
const used = (member: Guest, n: number) => pool().query("update public.workspaces set runs_used = $2 where id = $1", [member.workspaceId, n]);
/** What a refused start must leave behind: nothing. */
async function traces(member: Guest) {
  const { rows } = await pool().query(
    `select (select count(*)::int from public.runs where workspace_id = $1) as runs,
            (select count(*)::int from public.investigations where workspace_id = $1) as investigations,
            (select count(*)::int from public.incidents where workspace_id = $1 and status <> 'open') as changed,
            runs_used as used from public.workspaces where id = $1`, [member.workspaceId]);
  return { ...rows[0], scheduled: as(member).scheduled().length };
}

it("lets a guest with one run left start one of two investigations sent together", async () => {
  const me = await guest();
  await used(me, 2);
  const asked = vi.spyOn(recordedChat, "ask");
  const incidents = [await failure(me, SERVICES[0]), await failure(me, SERVICES[1])];
  const replies = await Promise.all(incidents.map((id) => as(me).start(id)));
  expect(replies.map((reply) => reply.status).sort()).toEqual([202, 429]);
  const [yes, no] = replies.sort((a, b) => a.status - b.status);
  expect(await yes!.json()).toMatchObject({ runsLeft: 0 });
  expect(await no!.json()).toMatchObject({ code: "run_limit_reached", detail: "You have used all 3 demo runs." });
  // Waiting does not help.
  expect(no!.headers.has("retry-after")).toBe(false);
  expect(await traces(me)).toEqual({ runs: 1, investigations: 1, changed: 1, used: 3, scheduled: 1 });
  expect(await runsToday()).toBe(1);
  expect(asked).not.toHaveBeenCalled();
});

it("refuses the 31st guest run of the day, also when requests arrive together", async () => {
  await setRunsToday(28);
  const guests = [await guest(), await guest(), await guest(), await guest()];
  const incidents = await Promise.all(guests.map((one) => failure(one)));
  const replies = await Promise.all(guests.map((one, n) => as(one).start(incidents[n]!)));
  expect(replies.map((reply) => reply.status).sort()).toEqual([202, 202, 429, 429]);
  expect(await runsToday()).toBe(30);
  for (const [n, reply] of replies.entries()) {
    if (reply.status === 202) continue;
    expect(await reply.json()).toMatchObject({ code: "daily_limit_reached", detail: "Today's demo runs are used up." });
    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    expect(Math.abs(Number(reply.headers.get("retry-after")) - (midnight - now.getTime()) / 1_000)).toBeLessThan(5);
    expect(await traces(guests[n]!)).toEqual({ runs: 0, investigations: 0, changed: 0, used: 0, scheduled: 0 });
  }
  // The owner pays for the key.
  expect((await as(await owner()).session()).status).toBe(200);
  await started(await owner());
  expect(await runsToday()).toBe(30);
});

it.each(["off", "", "ON", "true", undefined])("refuses guests, but not the owner, when live runs are set to %s", async (value) => {
  vi.stubEnv("GUEST_RUNS_ENABLED", value);
  const me = await guest();
  const reply = await as(me).start(await failure(me));
  expect(reply.status).toBe(403);
  expect(await reply.json()).toMatchObject({ code: "guest_runs_disabled" });
  expect(await traces(me)).toEqual({ runs: 0, investigations: 0, changed: 0, used: 0, scheduled: 0 });
  expect(await runsToday()).toBe(0);
  await started(await owner());
});

it("counts a double click once, and nothing for the run that is active already", async () => {
  const me = await guest();
  const incidentId = await failure(me);
  const replies = await Promise.all([as(me).start(incidentId), as(me).start(incidentId)]);
  expect(replies.map((reply) => reply.status).sort()).toEqual([200, 202]);
  const [again, first] = (await Promise.all(replies.sort((a, b) => a.status - b.status).map((reply) => reply.json())));
  expect(again).toEqual(first);
  // Even when no run is left, or live runs were turned off.
  await used(me, 3);
  vi.stubEnv("GUEST_RUNS_ENABLED", "off");
  expect((await as(me).start(incidentId)).status).toBe(200);
  expect(await traces(me)).toMatchObject({ runs: 1, used: 3, scheduled: 1 });
  expect(await runsToday()).toBe(1);
});

it("gives a guest three runs in all, not three a day, and shows how many are left", async () => {
  const me = await guest();
  expect(await left(me)).toBe(3);
  for (const n of [2, 1, 0]) {
    expect(await started(me, SERVICES[n])).toMatchObject({ runsLeft: n });
    expect(await left(me)).toBe(n);
  }
  // Midnight passes: the new day has no count yet.
  await pool().query("delete from public.usage_counters where day = (clock_timestamp() at time zone 'utc')::date");
  const reply = await as(me).start(await failure(me, SERVICES[3]));
  expect(reply.status).toBe(429);
  expect(await reply.json()).toMatchObject({ code: "run_limit_reached" });
  expect(await left(me)).toBe(0);
  expect(await runsToday()).toBe(0);
  expect((await as(await owner()).session().then((session) => session.json())).runsLeft).toBeNull();
});

it.each<[ChatFailure, number]>([
  ["rate_limited", 3], ["overloaded", 3], ["timeout", 3], ["network", 3], ["no_key", 3], ["invalid_reply", 3], ["refused", 2],
])("after the provider failed with %s, a guest has %i runs left", async (code, expected) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const me = await guest();
  const run = await started(me);
  const ref = { workspaceId: me.workspaceId, runId: run.id };
  const { model } = scripted(() => new ChatError(code));
  const timing = { attemptMs: 1_000, pausesMs: [1, 1] };
  await Promise.all([advanceRun(ref, { model, timing }), advanceRun(ref, { model, timing })]);
  await advanceRun(ref, { model, timing });
  expect((await stored(run.id)).failure).toBe(`provider_${code}`);
  expect(await left(me)).toBe(expected);
  // The day's count stays, so a failing provider cannot be called without end.
  expect(await runsToday()).toBe(1);
});

describe("a question", () => {
  const ask = (member: Guest, investigationId: string) => as(member).ask(investigationId, "When did the errors start?");

  it("of a guest without a run left, or with live runs off, is refused and calls no AI", async () => {
    const me = await guest();
    const { investigationId } = await investigated(me);
    await used(me, 3);
    const chat = vi.spyOn(recordedChat, "ask");
    const google = vi.spyOn(globalThis, "fetch");
    const before = { ...(await traces(me)), today: await runsToday() };
    const none = await ask(me, investigationId);
    expect(none.status).toBe(429);
    expect(await none.json()).toMatchObject({ code: "run_limit_reached" });
    await used(me, 1);
    for (const value of ["off", undefined]) {
      vi.stubEnv("GUEST_RUNS_ENABLED", value);
      const off = await ask(me, investigationId);
      expect(off.status).toBe(403);
      expect(await off.json()).toMatchObject({ code: "guest_runs_disabled" });
    }
    vi.stubEnv("GUEST_RUNS_ENABLED", "on");
    await setRunsToday(30);
    const late = await ask(me, investigationId);
    expect(late.status).toBe(429);
    expect(await late.json()).toMatchObject({ code: "daily_limit_reached" });
    expect(Number(late.headers.get("retry-after"))).toBeGreaterThan(0);
    await setRunsToday(before.today);
    await used(me, 3);
    expect({ ...(await traces(me)), today: await runsToday() }).toEqual(before);
    expect(chat).not.toHaveBeenCalled();
    // The session check goes to Supabase, and nothing goes to Google.
    expect(google.mock.calls.map(([input]) => String(input instanceof Request ? input.url : input)).filter((url) => !url.includes("/auth/v1/"))).toEqual([]);
  });

  it("uses one run, together with investigations, also when requests arrive together", async () => {
    const me = await guest();
    const first = await investigated(me);
    expect(await left(me)).toBe(2);
    expect(await asked(me, first.investigationId, "Why?")).toMatchObject({ runsLeft: 1 });
    expect(await runsToday()).toBe(2);
    // Refused, so not counted.
    expect((await ask(me, first.investigationId)).status).toBe(409);
    expect((await as(me).ask(first.investigationId, "")).status).toBe(422);
    expect(await left(me)).toBe(1);
    // One run left, and two ways to use it.
    const other = await failure(me, SERVICES[1]);
    await pool().query("update public.runs set status = 'completed', finished_at = now() where workspace_id = $1", [me.workspaceId]);
    const replies = await Promise.all([ask(me, first.investigationId), as(me).start(other)]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([202, 429]);
    expect(await left(me)).toBe(0);
    expect(await runsToday()).toBe(3);
  });

  it("that fails because of the provider is given back once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const me = await guest();
    const { investigationId } = await investigated(me);
    const { id } = await asked(me, investigationId, "Why?");
    const { model } = scripted(() => new ChatError("overloaded"));
    const again = () => advanceRun({ workspaceId: me.workspaceId, runId: id }, { model, timing: { attemptMs: 1_000, pausesMs: [1, 1] } });
    await Promise.all([again(), again()]);
    await again();
    expect((await stored(id)).failure).toBe("provider_overloaded");
    expect(await left(me)).toBe(2);
    expect(await runsToday()).toBe(2);
  });
});

it("shows empty replies as a failure, and gives the run back", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const me = await guest();
  const empty = scripted(() => new AIMessage(""));
  const options = { model: empty.model, timing: { attemptMs: 1_000, pausesMs: [1, 1] } };
  const failed = { status: "failed", failure: { code: "provider_invalid_reply" }, findings: [], notices: [], usage: { modelCalls: 3 } };
  const run = await started(me);
  await advanceRun({ workspaceId: me.workspaceId, runId: run.id }, options);
  expect(await readRun(me, run.id)).toMatchObject(failed);
  expect(await left(me)).toBe(3);

  const { investigationId } = await investigated(me, SERVICES[1]);
  const { id } = await asked(me, investigationId, "Why?");
  await advanceRun({ workspaceId: me.workspaceId, runId: id }, options);
  // It has the evidence of the investigation, so it first goes on to the answer.
  expect(await readRun(me, id)).toMatchObject({ ...failed, answer: null, notices: [{ code: "collecting_ended" }], usage: { modelCalls: 6 } });
  expect(empty.requests).toHaveLength(9);
  expect(await left(me)).toBe(2);
});

it("asks once when the provider blocks the reply, and the run still counts", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const me = await guest();
  const run = await started(me);
  const requests = fakeGoogle(() => Response.json({ candidates: [{ finishReason: "SAFETY" }] }));
  await advanceRun({ workspaceId: me.workspaceId, runId: run.id }, { timing: { attemptMs: 5_000, pausesMs: [1, 1] } });
  expect(requests).toHaveLength(1);
  expect(await readRun(me, run.id)).toMatchObject({ status: "failed", failure: { code: "provider_refused" }, usage: { modelCalls: 1 } });
  expect(await left(me)).toBe(2);
});

describe("live runs that are turned off", () => {
  const off = () => vi.stubEnv("GUEST_RUNS_ENABLED", "off");
  const failed = { status: "failed", failure: { code: "guest_runs_disabled", message: "Live runs were turned off for guests before this one had ended." } };
  /** Every way to a provider. */
  function watchAi() {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const [chat, embedding] = [vi.spyOn(recordedChat, "ask"), vi.spyOn(embeddings, "embedQuery")];
    return () => chat.mock.calls.length + embedding.mock.calls.length;
  }

  it("end a run that waits or has done one step, with a reason and without another call, and give it back", async () => {
    const me = await guest();
    const [waiting, begun] = [await started(me), await started(me, SERVICES[1])];
    const { model, requests } = scripted(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return everything();
    });
    await advanceRun({ workspaceId: me.workspaceId, runId: begun.id }, { model, segmentMs: 1_400 });
    expect(requests).toHaveLength(1);
    expect(await stored(begun.id)).toMatchObject({ status: "running" });
    expect(await left(me)).toBe(1);
    off();
    const calls = watchAi();
    for (const { id } of [waiting, begun]) {
      const events = await received(await as(me).events(id));
      expect(events.at(-1)).toMatchObject({ event: "run_status", data: failed });
      expect(await readRun(me, id)).toMatchObject(failed);
    }
    expect(calls()).toBe(0);
    expect(await left(me)).toBe(3);
  });

  it("end a run between two steps, and keep its evidence", async () => {
    const me = await guest();
    const run = await started(me);
    const calls = watchAi();
    const { model, requests } = scripted(everything, () => {
      off();
      return done();
    });
    await advanceRun({ workspaceId: me.workspaceId, runId: run.id }, { model });
    expect(requests).toHaveLength(2);
    // Of the runbook search in the first turn.
    expect(calls()).toBe(1);
    expect(await readRun(me, run.id)).toMatchObject(failed);
    expect((await savedFor({ workspaceId: me.workspaceId, runId: run.id } as TestRun)).evidence.length).toBeGreaterThan(20);
  });

  it("also end a question, but do not concern the owner", async () => {
    const [me, boss] = [await guest(), await owner()];
    const { investigationId } = await investigated(me);
    const question = await asked(me, investigationId, "Why?");
    const run = await started(boss);
    off();
    const calls = watchAi();
    await advanceRun({ workspaceId: me.workspaceId, runId: question.id });
    expect(await readRun(me, question.id)).toMatchObject({ ...failed, answer: null });
    expect(calls()).toBe(0);
    await advanceRun({ workspaceId: boss.workspaceId, runId: run.id });
    expect(await stored(run.id)).toMatchObject({ status: "waiting_approval" });
    expect(calls()).toBeGreaterThan(0);
  });
});

it("does not give back a cancelled or completed run", async () => {
  const me = await guest();
  const run = await started(me);
  await as(me).cancel(run.id);
  await received(await as(me).events((await started(me, SERVICES[1])).id));
  expect(await left(me)).toBe(1);
});

it("lets GUEST_RUNS_PER_DAY change the limit of the day, and ignores nonsense", async () => {
  const me = await guest();
  const incidentId = await failure(me);
  vi.stubEnv("GUEST_RUNS_PER_DAY", "0");
  expect(await (await as(me).start(incidentId)).json()).toMatchObject({ code: "daily_limit_reached" });
  await setRunsToday(30);
  for (const value of ["-1", "many", "1e9", ""]) {
    vi.stubEnv("GUEST_RUNS_PER_DAY", value);
    expect((await as(me).start(incidentId)).status, value).toBe(429);
  }
  vi.stubEnv("GUEST_RUNS_PER_DAY", "31");
  expect((await as(me).start(incidentId)).status).toBe(202);
});

it("refuses an expired guest", async () => {
  const me = await guest();
  const incidentId = await failure(me);
  await pool().query("update public.workspaces set expires_at = now() where id = $1", [me.workspaceId]);
  const reply = await as(me).start(incidentId);
  expect(reply.status).toBe(401);
  expect(await reply.json()).toMatchObject({ code: "workspace_expired" });
  expect(await runsToday()).toBe(0);
});
