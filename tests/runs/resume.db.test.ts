import type { AIMessage } from "@langchain/core/messages";
import { emptyCheckpoint } from "@langchain/langgraph-checkpoint";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ChatError } from "@/server/ai/chat";
import { threadId } from "@/server/agent/investigate";
import { pool } from "@/server/db/privileged";
import { checkpointer } from "@/server/runs/checkpoints";
import { advanceRun } from "@/server/runs/execute";
import { LeaseLost, takeLease } from "@/server/runs/lease";
import { everything, savedFor, scripted, textOf, type TestRun } from "../agent/helpers";
import { removeCreatedGuests } from "../access/helpers";
import { as, asked, decided, expireLease, inOwnProcess, investigated, owner, proposed, readRun, received, savedStates, started, stored, until, type Kill } from "./helpers";

vi.mock("next/headers", async () => (await import("./helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("./helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

async function newRun() {
  const me = await owner();
  const run = await started(me);
  return { me, run, ref: { workspaceId: me.workspaceId, runId: run.id } as TestRun };
}
/** Without the segment, which says how often a server took over. */
async function outcome(ref: TestRun) {
  const { run: { segment, ...run }, ...saved } = await savedFor(ref);
  return { ...saved, run, segment: segment as number };
}

type Moments = [Kill["before"], number][];
const killsOf = (moments: Moments) => moments.flatMap(([before, count]) => Array.from({ length: count }, (_, n): Kill => ({ before, nth: n + 1 })));

/** Of the recorded investigation until its pause: each step is saved first as a step and then as the state. */
const MOMENTS: Moments = [["save the state", 10], ["save a step", 10], ["save a tool call", 4], ["save the proposal", 1], ["pause", 1]];
/** After the ticket was approved. */
const LATER: Moments = [["save the state", 3], ["save a step", 4], ["create the ticket", 1], ["end the run", 1]];

describe("a killed server", () => {
  let expected: Awaited<ReturnType<typeof outcome>>;
  beforeAll(async () => {
    const { me, ref } = await newRun();
    // The kills below cover every moment only as long as these numbers are right.
    expect(JSON.parse(await inOwnProcess(ref))).toEqual(Object.fromEntries(MOMENTS));
    expect((await outcome(ref)).run.status).toBe("waiting_approval");
    await decided(me, ref.runId);
    expect(JSON.parse(await inOwnProcess(ref))).toEqual(Object.fromEntries(LATER));
    expected = await outcome(ref);
    expect(expected).toMatchObject({ segment: 2, run: { status: "completed" }, proposals: [{ status: "approved" }], tickets: [{ number: 1 }] });
  }, 30_000);

  it.concurrent.each(killsOf(MOMENTS))("before it could $before ($nth) loses and repeats nothing", async (kill) => {
    const { me, run, ref } = await newRun();
    expect(await inOwnProcess(ref, kill)).toBe("killed");
    expect(await stored(run.id)).toMatchObject({ status: "running", segment: 1 });
    const seen = (await savedFor(ref)).events;
    await expireLease(run.id);
    expect((await received(await as(me).events(run.id))).at(-1)!.data).toEqual({ status: "waiting_approval" });
    await decided(me, run.id);
    const events = await received(await as(me).events(run.id));
    expect(events.map((event) => event.id)).toEqual(expected.events.map((event) => event.seq));
    const after = await outcome(ref);
    expect(after).toEqual({ ...expected, segment: 3 });
    expect(after.events.slice(0, seen.length)).toEqual(seen);
    expect(await savedStates(run.id)).toBe(0);
  }, 60_000);

  // One of them is killed after the ticket was created, and before that step was saved.
  it.concurrent.each(killsOf(LATER))("after the approval, before it could $before ($nth), leaves one ticket", async (kill) => {
    const me = await owner();
    const run = await proposed(me);
    const ref = { workspaceId: me.workspaceId, runId: run.id } as TestRun;
    await decided(me, run.id);
    expect(await inOwnProcess(ref, kill)).toBe("killed");
    expect(await stored(run.id)).toMatchObject({ status: "running", segment: 2 });
    await expireLease(run.id);
    await received(await as(me).events(run.id));
    expect(await outcome(ref)).toEqual({ ...expected, segment: 3 });
    expect(await savedStates(run.id)).toBe(0);
  }, 60_000);

  it("holds up the others only until its lease runs out", async () => {
    const { me, run, ref } = await newRun();
    expect(await inOwnProcess(ref, { before: "save a step", nth: 4 })).toBe("killed");
    await advanceRun(ref);
    expect((await stored(run.id)).segment).toBe(1);
    await pool().query("update public.runs set lease_until = clock_timestamp() + interval '2 seconds' where id = $1", [run.id]);
    const from = performance.now();
    expect((await received(await as(me).events(run.id))).at(-1)!.data).toEqual({ status: "waiting_approval" });
    expect(performance.now() - from).toBeGreaterThan(1_500);
  });
});

describe("a question whose server is killed", () => {
  /** Of the recorded answer: four steps, and no search. */
  const QUESTION_MOMENTS: Moments = [["save the state", 6], ["save a step", 5], ["end the run", 1]];

  async function newQuestion() {
    const me = await owner();
    const first = await investigated(me);
    const { id } = await asked(me, first.investigationId, "Did this happen before the last change?");
    return { me, first: { workspaceId: me.workspaceId, runId: first.id } as TestRun, ref: { workspaceId: me.workspaceId, runId: id } as TestRun };
  }
  const text = async ({ me, ref }: Awaited<ReturnType<typeof newQuestion>>) => {
    const { answer, usage } = await readRun(me, ref.runId);
    return { text: answer!.text.replace(/\d\d:\d\d:\d\d UTC/g, "TIME"), labels: answer!.citations.map(({ label }) => label), modelCalls: usage.modelCalls };
  };

  it("is answered once when it is opened again, and the first run stays as it was", async () => {
    const calm = await newQuestion();
    expect(JSON.parse(await inOwnProcess(calm.ref))).toEqual(Object.fromEntries(QUESTION_MOMENTS));
    const expected = { ...(await outcome(calm.ref)), ...(await text(calm)) };
    expect(expected).toMatchObject({ run: { status: "completed" }, modelCalls: 2 });

    // The first moment is before anything was saved. The others follow for completeness.
    await Promise.all(killsOf(QUESTION_MOMENTS).map(async (kill) => {
      const one = await newQuestion();
      const { me, first, ref } = one;
      const before = await outcome(first);
      expect(await inOwnProcess(ref, kill)).toBe("killed");
      await expireLease(ref.runId);
      const events = await received(await as(me).events(ref.runId));
      expect(events.at(-1)!.data).toEqual({ status: "completed" });
      expect({ ...(await outcome(ref)), ...(await text(one)) }, JSON.stringify(kill)).toEqual({ ...expected, segment: 2 });
      expect(await outcome(first)).toEqual(before);
      expect(await savedStates(ref.runId)).toBe(0);
      expect((await pool().query("select count(*)::int as n from public.runs where workspace_id = $1", [me.workspaceId])).rows[0].n).toBe(2);
    }));
  }, 90_000);
});

describe.concurrent("two servers", () => {
  it("that start together: one advances the run", async () => {
    const { me, run, ref } = await newRun();
    const printed = Promise.all([inOwnProcess(ref), inOwnProcess(ref)]);
    const streams = Promise.all(Array.from({ length: 3 }, async () => received(await as(me).events(run.id))));
    await Promise.all([printed, streams, advanceRun(ref), advanceRun(ref)]);
    expect((await outcome(ref)).segment).toBe(1);
    for (const events of await streams) expect(events.at(-1)!.data).toEqual({ status: "waiting_approval" });
    expect((await printed).filter((text) => text !== "{}").length).toBeLessThanOrEqual(1);
  }, 30_000);

  it("of which one wakes up late: it can save nothing more", async () => {
    const { run, ref } = await newRun();
    let answer: (message: AIMessage) => void = () => {};
    const { model, requests } = scripted(everything, () => new Promise<AIMessage>((resolve) => (answer = resolve)));
    const late = advanceRun(ref, { model, renewMs: 600_000 });
    await until(() => requests.length === 2);
    await expireLease(run.id);
    await advanceRun(ref);
    const after = await outcome(ref);
    expect(after).toMatchObject({ segment: 2, run: { status: "waiting_approval" } });
    const states = await savedStates(run.id);
    answer(everything());
    await late;
    expect(await outcome(ref)).toEqual(after);
    expect(requests).toHaveLength(2);
    expect(await savedStates(run.id)).toBe(states);
  });

  it("refuses every kind of write once the lease has run out, even if nobody took over", async () => {
    const { run, ref } = await newRun();
    const lease = (await takeLease(ref))!;
    const save = () => checkpointer(lease.write).put(
      { configurable: { thread_id: threadId(ref.workspaceId, run.id) } }, emptyCheckpoint(), { source: "input", step: -1, parents: {} }, {});
    await save();
    expect(await savedStates(run.id)).toBe(1);
    expect(await takeLease(ref)).toBeNull();
    expect(await lease.renew()).toBe(true);
    await expireLease(run.id);
    const before = await outcome(ref);

    // Not vi.fn: Vitest empties its count whenever another test starts, and these run at the same time.
    let worked = 0;
    const work = async () => void worked++;
    for (const attempt of [() => lease.write(work), () => lease.wait(), () => lease.complete(), () => lease.fail("internal"), save]) {
      await expect(attempt()).rejects.toThrow(LeaseLost);
    }
    expect(worked).toBe(0);
    expect(await lease.renew()).toBe(false);
    await lease.release(60_000);
    expect(await outcome(ref)).toEqual(before);
    expect(await savedStates(run.id)).toBe(1);

    // The next one is not disturbed by the first.
    const next = (await takeLease(ref))!;
    await lease.release();
    await expect(lease.complete()).rejects.toThrow(LeaseLost);
    await next.complete();
    expect(await outcome(ref)).toMatchObject({ segment: 2, run: { status: "completed" } });
  });

  it("stops quietly when the workspace is deleted", async () => {
    const { me, ref } = await newRun();
    const lease = (await takeLease(ref))!;
    await pool().query("delete from public.workspaces where id = $1", [me.workspaceId]);
    await expect(lease.write(async () => 1)).rejects.toThrow(LeaseLost);
    expect(await takeLease(ref)).toBeNull();
  });
});

describe.concurrent("parts of a run", () => {
  it("end at a step boundary when the time is up, and the stream starts the next one", async () => {
    const { me, run, ref } = await newRun();
    for (let part = 1; part <= 3; part++) {
      const { model } = scripted(everything);
      // Each asks once, waits out its time and stops.
      await advanceRun(ref, { model: { ask: async (request) => (await new Promise((resolve) => setTimeout(resolve, 150)), model.ask(request)) }, segmentMs: 100 });
      const after = await stored(run.id);
      expect(after).toMatchObject({ status: "running", segment: part });
      expect(after.lease_until.getTime()).toBeLessThan(Date.now() + 500);
    }
    const events = await received(await as(me).events(run.id));
    expect(events.at(-1)!.data).toEqual({ status: "waiting_approval" });
    expect(new Set(events.map((event) => event.id)).size).toBe(events.length);
    expect((await stored(run.id)).segment).toBe(4);
  });

  it("keep the lease for as long as they work", async () => {
    const { me, run, ref } = await newRun();
    let answer: (message: AIMessage) => void = () => {};
    const { model, requests } = scripted(() => new Promise<AIMessage>((resolve) => (answer = resolve)));
    const working = advanceRun(ref, { model, leaseMs: 1_500, renewMs: 200 });
    await until(() => requests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(await takeLease(ref)).toBeNull();
    answer(everything());
    await until(() => requests.length === 2);
    expect((await stored(run.id)).segment).toBe(1);
    await as(me).cancel(run.id);
    await working;
  });
});

describe.concurrent("trying again", () => {
  it.each(["failed", "cancelled"])("after a %s run starts from the beginning", async (status) => {
    const { me, run, ref } = await newRun();
    const { model, requests } = scripted(everything, () => (status === "failed" ? new ChatError("refused") : new Promise<never>(() => {})));
    const first = advanceRun(ref, { model });
    if (status === "cancelled") {
      await until(() => requests.length === 2);
      await as(me).cancel(run.id);
    }
    await first;
    const before = await outcome(ref);
    expect(before.run.status).toBe(status);

    const reply = await as(me).start(run.incidentId);
    expect(reply.status).toBe(202);
    const next = await reply.json();
    expect(next).toMatchObject({ investigationId: run.investigationId, status: "queued" });
    expect(next.id).not.toBe(run.id);
    const again = scripted(everything, () => new ChatError("refused"));
    await advanceRun({ workspaceId: me.workspaceId, runId: next.id }, { model: again.model });
    // The instructions and the incident, and nothing of the first run.
    expect(again.requests[0]!.messages).toHaveLength(2);
    expect(textOf(again.requests[0]!.messages)).not.toContain("idle=0");
    const result = await readRun(me, next.id);
    expect(result.usage.modelCalls).toBe(2);
    expect(result.toolCalls.map((call) => call.callKey)).toEqual(["1.1", "1.2", "1.3"]);
    expect(await outcome(ref)).toEqual(before);
  });
});
