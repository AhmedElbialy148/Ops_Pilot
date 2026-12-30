import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { describeFailure } from "@/server/runs/failures";
import { removeCreatedGuests, type Guest } from "../access/helpers";
import {
  asked, decided, owner, proposalOf, proposed, readRun, savedStates, started, stored, ticketsOf,
} from "../runs/helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

// What the hourly job calls.
const close = () => pool().query("call private.close_abandoned_runs()");
const silentFor = (runId: string, time: string) =>
  pool().query("update public.runs set progress_at = clock_timestamp() - $2::interval where id = $1", [runId, time]);
const lastEvent = async (runId: string) =>
  (await pool().query("select type, data from public.run_events where run_id = $1 order by seq desc limit 1", [runId])).rows[0];

let me: Guest;
beforeAll(async () => {
  me = await owner();
});
afterAll(removeCreatedGuests);

it("creates the ticket of an approved proposal when nobody opens the run for an hour", async () => {
  const run = await proposed(me);
  await decided(me, run.id);
  await silentFor(run.id, "59 minutes");
  await close();
  expect(await stored(run.id)).toMatchObject({ status: "running" });
  expect(await ticketsOf(me)).toEqual([]);

  await silentFor(run.id, "61 minutes");
  // Another server is at work, however long ago its last step was.
  await pool().query("update public.runs set lease_until = clock_timestamp() + interval '20 seconds' where id = $1", [run.id]);
  await close();
  // The same when that server took over just after the job had chosen its runs.
  expect((await pool().query("select private.close_if_abandoned($1) as how", [run.id])).rows[0].how).toBeNull();
  expect(await stored(run.id)).toMatchObject({ status: "running" });
  await pool().query("update public.runs set lease_until = clock_timestamp() - interval '1 second' where id = $1", [run.id]);

  // Two jobs at once are as good as one.
  await Promise.all([close(), close()]);
  expect(await stored(run.id)).toMatchObject({ status: "completed", lease_until: null, finished_at: expect.any(Date) });
  const { id, title, body } = await proposalOf(run.id);
  expect(await ticketsOf(me)).toMatchObject([{ approval_id: id, title, body, incident_id: run.incidentId }]);
  expect(await lastEvent(run.id)).toEqual({ type: "run_status", data: { status: "completed" } });
  expect(await savedStates(run.id)).toBe(0);
  await close();
  expect(await ticketsOf(me)).toHaveLength(1);
});

it("ends a proposal that nobody answered, and only then", async () => {
  const run = await proposed(me, "sign-in");
  await silentFor(run.id, "25 hours");
  await close();
  expect(await proposalOf(run.id)).toMatchObject({ status: "pending" });
  await pool().query("update public.approvals set expires_at = clock_timestamp() where run_id = $1", [run.id]);
  await close();
  expect(await proposalOf(run.id)).toMatchObject({ status: "expired" });
  expect(await stored(run.id)).toMatchObject({ status: "completed", failure: null });
  expect(await savedStates(run.id)).toBe(0);
});

it("completes a run whose proposal was denied when nobody opens it for an hour, without a ticket", async () => {
  const member = await owner();
  const run = await proposed(member);
  await decided(member, run.id, "deny");
  await silentFor(run.id, "59 minutes");
  await close();
  expect(await stored(run.id)).toMatchObject({ status: "running" });
  await silentFor(run.id, "61 minutes");
  // Another server is at work.
  await pool().query("update public.runs set lease_until = clock_timestamp() + interval '20 seconds' where id = $1", [run.id]);
  await close();
  expect(await stored(run.id)).toMatchObject({ status: "running" });
  await pool().query("update public.runs set lease_until = null where id = $1", [run.id]);
  await close();
  expect(await stored(run.id)).toMatchObject({ status: "completed", failure: null, finished_at: expect.any(Date) });
  expect(await lastEvent(run.id)).toEqual({ type: "run_status", data: { status: "completed" } });
  expect(await ticketsOf(member)).toEqual([]);
  expect(await savedStates(run.id)).toBe(0);
  // With findings, all evidence and a denial, the page offers no new try.
  expect(await readRun(member, run.id)).toMatchObject({ status: "completed", failure: null, partial: false, findings: [{}], proposal: { status: "denied", ticket: null } });
});

it("marks any other run without progress for 24 hours as failed, and keeps what it found", async () => {
  const run = await proposed(me, "product-images");
  // It was interrupted after it had saved its findings.
  await pool().query("delete from public.approvals where run_id = $1", [run.id]);
  await pool().query("update public.runs set status = 'running' where id = $1", [run.id]);
  const question = await asked(me, run.investigationId, "Why?");
  const idle = [await started(await owner(), "order-jobs"), question, run];
  for (const { id } of idle) await silentFor(id, "23 hours 59 minutes");
  await close();
  for (const { id } of idle) expect((await stored(id)).status).toMatch(/queued|running/);
  for (const { id } of idle) await silentFor(id, "24 hours");
  await close();
  // The words are written in the database and in the app.
  const failure = describeFailure("abandoned")!;
  for (const { id } of idle) {
    expect(await stored(id)).toMatchObject({ status: "failed", failure: "abandoned" });
    expect(await lastEvent(id)).toEqual({ type: "run_status", data: { status: "failed", failure } });
  }
  expect(await readRun(me, run.id)).toMatchObject({ failure, findings: [{}], proposal: null });
});

it("goes on when one run cannot be closed", async () => {
  const [bad, good] = [await owner(), await owner()];
  const runs = [await proposed(bad), await proposed(good)] as const;
  for (const [index, member] of [bad, good].entries()) await decided(member, runs[index]!.id);
  // The bad one comes first.
  await silentFor(runs[0].id, "3 hours");
  await silentFor(runs[1].id, "2 hours");
  // Its ticket cannot be saved, because the number after the highest one does not exist.
  await pool().query(
    `insert into public.tickets (workspace_id, incident_id, approval_id, number, title, body, position)
     select a.workspace_id, $2, a.id, 2147483647, 'x', 'x', 1 from public.approvals a where a.run_id = $1`, [await otherRun(bad, runs[0].incidentId), runs[0].incidentId]);
  await close();
  expect(await stored(runs[0].id)).toMatchObject({ status: "running" });
  expect(await stored(runs[1].id)).toMatchObject({ status: "completed" });
  expect(await ticketsOf(good)).toHaveLength(1);
  expect(await ticketsOf(bad)).toHaveLength(1);
});

/** An ended run of the same incident with an approved proposal, for a ticket that is in the way. */
async function otherRun({ workspaceId, userId }: Guest, incidentId: string): Promise<string> {
  const { rows } = await pool().query(
    `with run as (
       insert into public.runs (workspace_id, investigation_id, kind, status, finished_at)
       select workspace_id, id, 'initial', 'completed', now() from public.investigations where workspace_id = $1 and incident_id = $2
       returning id, workspace_id, investigation_id)
     insert into public.approvals (workspace_id, investigation_id, run_id, status, title, body, payload_hash, decided_by, decided_at)
     select workspace_id, investigation_id, id, 'approved', 'x', 'x', 'sha256:' || repeat('0', 64), $3, now() from run returning run_id`,
    [workspaceId, incidentId, userId]);
  return rows[0].run_id;
}
