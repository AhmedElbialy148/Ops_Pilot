import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { STREAMS_PER_RUN, STREAMS_PER_WORKSPACE } from "@/server/runs/streams";
import { newRun } from "../agent/helpers";
import { removeCreatedGuests, type Guest } from "../access/helpers";
import { as, failure, owner, received, until } from "./helpers";

vi.mock("next/headers", async () => (await import("./helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("./helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

let me: Guest;
beforeEach(async () => {
  me = await owner();
});

/** A run that another server holds. */
async function heldRun(key?: string, member = me) {
  const { runId } = await newRun(member.workspaceId, await failure(member, key));
  await pool().query("update public.runs set status = 'running', segment = 1, lease_until = now() + interval '1 hour' where id = $1", [runId]);
  return runId;
}
const say = (runId: string, step: string) =>
  pool().query("select private.add_run_event($1, $2, 'step_started', jsonb_build_object('step', $2::text))", [runId, step]);
const places = async (runId?: string) =>
  (await pool().query("select expires_at from public.run_streams where workspace_id = $1 and ($2::uuid is null or run_id = $2)", [me.workspaceId, runId])).rows;
const open = (runId: string, count: number, signal?: AbortSignal) =>
  Promise.all(Array.from({ length: count }, () => as(me).events(runId, undefined, signal)));
const statuses = (replies: Response[]) => replies.map((reply) => reply.status).sort();

it("refuses a fourth stream of one run, also when requests arrive together, and the others go on", async () => {
  const [runId, other] = [await heldRun(), await heldRun("sign-in")];
  const replies = await open(runId, 5);
  expect(statuses(replies)).toEqual([200, 200, 200, 429, 429]);
  const refused = replies.find((reply) => reply.status === 429)!;
  expect(await refused.json()).toMatchObject({ code: "rate_limited" });
  expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(await places(runId)).toHaveLength(STREAMS_PER_RUN);

  // Another run still has places, and the open streams get what happens now.
  const [second] = await open(other, 1);
  expect(second!.status).toBe(200);
  const streams = replies.filter((reply) => reply.status === 200);
  const reading = Promise.all(streams.map((reply) => received(reply, (event) => event.data.step === "analyse")));
  await say(runId, "analyse");
  for (const events of await reading) expect(events.at(-1)).toMatchObject({ event: "step_started", data: { step: "analyse" } });
  await second!.body!.cancel();
  await until(async () => (await places()).length === 0);
});

it("refuses a seventh stream of one workspace, and leaves other workspaces alone", async () => {
  const runs = [await heldRun(), await heldRun("sign-in"), await heldRun("product-images")];
  const replies = [...(await open(runs[0]!, 3)), ...(await open(runs[1]!, 3))];
  expect(statuses(replies)).toEqual(Array(STREAMS_PER_WORKSPACE).fill(200));
  expect((await as(me).events(runs[2]!)).status).toBe(429);
  const other = await owner();
  const theirs = await as(other).events(await heldRun(undefined, other));
  expect(theirs.status).toBe(200);
  await Promise.all([...replies, theirs].map((reply) => reply.body!.cancel()));
  await until(async () => (await places()).length === 0);
  const [free] = await open(runs[2]!, 1);
  expect(free!.status).toBe(200);
  await free!.body!.cancel();
});

it("gives a place back when the browser leaves, unread or not, and when the run ends", async () => {
  const runId = await heldRun();
  const leaving = new AbortController();
  await open(runId, 3, leaving.signal);
  leaving.abort();
  await until(async () => (await places()).length === 0);

  const [reply] = await open(runId, 1);
  const reading = received(reply!);
  await pool().query("update public.runs set status = 'cancelled', lease_until = null where id = $1", [runId]);
  await reading;
  await until(async () => (await places()).length === 0);
  // An already closed request takes none for long either.
  await open(await heldRun("sign-in"), 1, AbortSignal.abort());
  await until(async () => (await places()).length === 0);
});

it("frees the places of a server that stopped once they expire", async () => {
  const runId = await heldRun();
  await pool().query(
    `insert into public.run_streams (workspace_id, run_id, expires_at)
     select $1, $2, now() + interval '30 seconds' from generate_series(1, 3)`, [me.workspaceId, runId]);
  expect((await as(me).events(runId)).status).toBe(429);
  await pool().query("update public.run_streams set expires_at = now() where run_id = $1", [runId]);
  const [reply] = await open(runId, 1);
  expect(reply!.status).toBe(200);
  expect(await places(runId)).toHaveLength(1);
  await reply!.body!.cancel();
});

it("keeps its place with one write in 10 seconds, and ends when it lost it", async () => {
  const runId = await heldRun();
  const db = pool();
  const spy = vi.spyOn(db, "query");
  const [kept, lost] = await open(runId, 2);
  const [first] = await places(runId);
  const reading = [received(kept!), received(lost!)];
  await pool().query(
    "delete from public.run_streams where ctid = (select ctid from public.run_streams where run_id = $1 limit 1)", [runId]);
  await Promise.race(reading);
  expect(await places(runId)).toHaveLength(1);
  // Both streams renew at almost the same time, so the one that is left may do so a moment later.
  await expect.poll(async () => (await places(runId))[0].expires_at.getTime(), { timeout: 5_000 })
    .toBeGreaterThan(first.expires_at.getTime() + 8_000);
  expect(spy.mock.calls.filter(([text]) => String(text).includes("update public.run_streams")).length).toBeLessThanOrEqual(2);
  spy.mockRestore();
  await pool().query("update public.runs set status = 'cancelled', lease_until = null where id = $1", [runId]);
  await Promise.all(reading);
}, 30_000);
