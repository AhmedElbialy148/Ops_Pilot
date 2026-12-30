import { randomUUID } from "node:crypto";
import type { AIMessage } from "@langchain/core/messages";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { adminClient, pool } from "@/server/db/privileged";
import { advanceRun } from "@/server/runs/execute";
import { takeLease } from "@/server/runs/lease";
import { ROWS } from "../access/fixtures";
import { removeCreatedGuests, type Guest } from "../access/helpers";
import { everything, scripted } from "../agent/helpers";
import { connected, contents, countIn, tablesWith } from "../projects/helpers";
import { decided, investigated, owner, proposalOf, proposed, readRun, started, stored, ticketsOf, until } from "../runs/helpers";
import { accountOf, alone, byCron, checkpointsOf, deleteGuest, guestFor, hourly, onlyMine, waitedFor } from "./helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

let mine: Awaited<ReturnType<typeof onlyMine>>;
beforeAll(async () => {
  mine = await onlyMine();
});
afterAll(async () => {
  await mine.remove();
  await removeCreatedGuests();
});

const silentFor = (runId: string, time: string) =>
  pool().query("update public.runs set progress_at = clock_timestamp() - $2::interval where id = $1", [runId, time]);
const exists = async (workspaceId: string) => (await countIn("workspaces", "id", workspaceId)) === 1;
const rowsOf = async (workspaceId: string) =>
  Object.fromEntries(await Promise.all((await tablesWith("workspace_id")).map(async (table) => [table, await countIn(table, "workspace_id", workspaceId)])));

/** A guest whose time is up, with an incident, a run that waits for a decision, and so saved states. */
async function expiredGuest(): Promise<Guest> {
  // As an owner first, whose runs do not count for the day.
  const member = await owner();
  await proposed(member);
  await mine.mine(member);
  await guestFor(member, "-1 second");
  return member;
}

/** Expired logs, as a project of this workspace that keeps them for a day. */
async function backlog(member: Guest, logs: number): Promise<string> {
  const { id } = await connected(member, { logRetentionDays: 1 });
  await alone((client) => client.query(
    `insert into public.log_events (workspace_id, project_id, service, level, message, occurred_at, received_at)
     select $1, $2, 'web', 'info', n::text, now(), now() - interval '2 days' from generate_series(1, $3::int) n`, [member.workspaceId, id, logs]));
  return id;
}

describe("an expired guest", () => {
  it("leaves no row in any table, no saved state and no user", async () => {
    const me = await owner();
    for (const sql of ROWS) await pool().query(sql, [me.workspaceId]);
    const waiting = await proposed(me);
    await pool().query("insert into public.run_streams (workspace_id, run_id, expires_at) values ($1, $2, now() + interval '1 minute')", [me.workspaceId, waiting.id]);
    await pool().query(
      `insert into public.intake_minutes (workspace_id, project_id, started_at, requests)
       select workspace_id, id, now(), 1 from public.projects where workspace_id = $1`, [me.workspaceId]);
    await mine.mine(me);
    await guestFor(me, "-1 second");
    // Otherwise a table of a later migration would be tested without a row.
    for (const [table, rows] of Object.entries(await rowsOf(me.workspaceId))) expect(rows, table).toBeGreaterThan(0);
    expect(await checkpointsOf(me.workspaceId)).toBeGreaterThan(0);
    expect(await accountOf(me.userId)).toMatchObject({ users: 1, sessions: 1, refresh_tokens: 1 });

    await hourly();
    for (const [table, rows] of Object.entries(await rowsOf(me.workspaceId))) expect(rows, table).toBe(0);
    expect(await exists(me.workspaceId)).toBe(false);
    expect(await checkpointsOf(me.workspaceId)).toBe(0);
    for (const [table, rows] of Object.entries(await accountOf(me.userId))) expect(rows, table).toBe(0);
    expect((await adminClient().auth.getUser(me.token)).data.user).toBeNull();
  });

  it("that cannot be deleted stays whole, holds nobody up, and is deleted in the next hour", async () => {
    const [bad, good, me] = [await expiredGuest(), await expiredGuest(), await owner()];
    // The bad one comes first.
    await guestFor(bad, "-1 hour");
    const logs = await backlog(me, 10);
    // The user is deleted last, when everything else is gone already.
    const table = `private.test_${randomUUID().replaceAll("-", "")}`;
    await pool().query(`create table ${table} (user_id uuid references auth.users (id))`);
    onTestFinished(async () => void (await pool().query(`drop table if exists ${table}`)));
    await pool().query(`insert into ${table} values ($1)`, [bad.userId]);
    const all = async () => [await contents(bad.workspaceId), await checkpointsOf(bad.workspaceId), await accountOf(bad.userId)];
    const before = await all();

    const warnings = await hourly();
    expect(warnings).toContainEqual(expect.stringMatching(new RegExp(`guest workspace ${bad.workspaceId} could not be deleted: .*foreign key`)));
    expect(await exists(bad.workspaceId)).toBe(true);
    expect(await all()).toEqual(before);
    expect(await exists(good.workspaceId)).toBe(false);
    expect(await countIn("log_events", "project_id", logs)).toBe(0);

    await pool().query(`drop table ${table}`);
    await hourly();
    expect(await exists(bad.workspaceId)).toBe(false);
    expect(await checkpointsOf(bad.workspaceId)).toBe(0);
  });

  it("that someone else holds is left for the next hour, and ticket moves and event streams finish first", async () => {
    const [held, good] = [await expiredGuest(), await expiredGuest()];
    await guestFor(held, "-1 hour");
    await alone(async (client) => {
      const { rows: [{ pid }] } = await client.query("select pg_backend_pid() as pid");
      await client.query("begin");
      await client.query("select 1 from public.workspaces where id = $1 for key share", [held.workspaceId]);
      expect(await hourly()).toContainEqual(expect.stringMatching(new RegExp(`${held.workspaceId} could not be deleted: .*lock timeout`)));
      expect([await exists(held.workspaceId), await exists(good.workspaceId)]).toEqual([true, false]);
      await client.query("commit");
      for (const lock of ["ticket_number", "run_streams"]) {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock(hashtextextended($1 || ':' || $2, 0))", [lock, held.workspaceId]);
        const deleted = deleteGuest(held.workspaceId).catch((error) => error);
        await waitedFor(pid);
        // Nothing is locked yet that the other one could need.
        await client.query("select 1 from public.runs where workspace_id = $1 for update nowait", [held.workspaceId]);
        await client.query(lock === "run_streams" ? "commit" : "select pg_sleep(5.5)");
        if (lock === "run_streams") expect(await deleted).toBe(true);
        else expect(await deleted).toMatchObject({ code: "55P03" });
        await client.query("rollback");
      }
    });
    expect(await exists(held.workspaceId)).toBe(false);
  });

  it("who added an email loses the workspace, but not the account", async () => {
    const me = await expiredGuest();
    await pool().query("update auth.users set is_anonymous = false where id = $1", [me.userId]);
    expect(await deleteGuest(me.workspaceId)).toBe(true);
    expect(await exists(me.workspaceId)).toBe(false);
    expect(await accountOf(me.userId)).toMatchObject({ users: 1 });
  });
});

describe("the hourly job loses nothing", () => {
  it("of a guest with one minute left, of the owner, of connected apps or of the library", async () => {
    const [me, visitor] = [await owner(), await owner()];
    for (const member of [me, visitor]) {
      for (const sql of ROWS) await pool().query(sql, [member.workspaceId]);
    }
    const app = await connected(me, { logRetentionDays: 2 });
    await pool().query("select private.store_batch($1, 'a', $2, '[]')", [app.id, JSON.stringify([{ timestamp: new Date(), level: "info", service: "web", message: "x" }])]);
    await pool().query("update public.log_events set received_at = now() - interval '47 hours' where project_id = $1", [app.id]);
    const idle = [await started(me, "order-jobs"), await started(visitor, "order-jobs")].map(({ id }) => id);
    for (const id of idle) await silentFor(id, "25 hours");
    // Allowed to be deleted, if the job thinks so.
    for (const member of [me, visitor]) await mine.mine(member);
    const library = async () =>
      (await pool().query("select d.id, d.status, count(p.id)::int as passages from public.documents d join public.passages p on p.document_id = d.id where d.workspace_id is null group by d.id order by d.id")).rows;
    const read = async (member: Guest) => {
      const { runs, run_events: events, ...others } = await contents(member.workspaceId) as Record<string, { id?: string; run_id?: string }[]>;
      return {
        others, account: await accountOf(member.userId),
        runs: runs!.filter(({ id }) => !idle.includes(id!)), events: events!.filter((event) => !idle.includes(event.run_id!)),
      };
    };
    const all = async () => [await read(me), await read(visitor), await library()];
    await guestFor(visitor, "1 minute");
    const before = await all();
    expect(before[2]).not.toEqual([]);
    await hourly();
    expect(await all()).toEqual(before);
    for (const id of idle) expect(await stored(id)).toMatchObject({ status: "failed", failure: "abandoned" });
  });

  it("of an owner whose workspace has a time in the past by mistake", async () => {
    const me = await owner();
    await alone(async (client) => {
      await client.query("begin");
      // The database does not allow it otherwise. Undone below.
      await client.query("alter table public.workspaces drop constraint only_guests_expire");
      await client.query("update public.workspaces set expires_at = now() - interval '1 year' where id = $1", [me.workspaceId]);
      const { rows } = await client.query("select private.delete_expired_guest($1) as deleted, exists (select 1 from public.workspaces where id = $1) as left", [me.workspaceId]);
      expect(rows).toEqual([{ deleted: false, left: true }]);
      // A guest whose time is unknown stays as well.
      await client.query("update public.workspaces set kind = 'guest', expires_at = null where id = $1", [me.workspaceId]);
      expect((await client.query("select private.delete_expired_guest($1) as deleted", [me.workspaceId])).rows).toEqual([{ deleted: false }]);
      await client.query("rollback");
    });
    expect(await exists(me.workspaceId)).toBe(true);
  });

  it("of a guest with time left, also when that was decided while the job waited", async () => {
    const me = await owner();
    await guestFor(me, "1 minute");
    expect(await deleteGuest(me.workspaceId)).toBe(false);
    let deleted: Promise<boolean>;
    await alone(async (client) => {
      const { rows: [{ pid }] } = await client.query("select pg_backend_pid() as pid");
      await guestFor(me, "1 second");
      await client.query("begin");
      await client.query("update public.workspaces set expires_at = clock_timestamp() + interval '1 hour' where id = $1", [me.workspaceId]);
      // For everybody else the time is up now.
      await until(async () => (await pool().query("select 1 from public.workspaces where id = $1 and expires_at <= clock_timestamp()", [me.workspaceId])).rowCount === 1);
      deleted = deleteGuest(me.workspaceId);
      await waitedFor(pid);
      await client.query("commit");
    });
    expect(await deleted!).toBe(false);
    expect(await exists(me.workspaceId)).toBe(true);
  });
});

describe("a run in progress when its workspace is deleted", () => {
  it("stops without a new row", async () => {
    const me = await owner();
    const run = await started(me);
    let answer: (message: AIMessage) => void = () => {};
    const { model, requests } = scripted(everything, () => new Promise<AIMessage>((resolve) => (answer = resolve)));
    // It does not notice by itself before it writes.
    const working = advanceRun({ workspaceId: me.workspaceId, runId: run.id }, { model, renewMs: 600_000 });
    await until(() => requests.length === 2);
    expect(await checkpointsOf(me.workspaceId)).toBeGreaterThan(0);
    await mine.mine(me);
    await guestFor(me, "-1 second");
    expect(await deleteGuest(me.workspaceId)).toBe(true);
    answer(everything());
    await working;
    for (const [table, rows] of Object.entries(await rowsOf(me.workspaceId))) expect(rows, table).toBe(0);
    expect(await checkpointsOf(me.workspaceId)).toBe(0);
    expect(requests).toHaveLength(2);
  });

  it("finishes the write that is under way, which is then deleted too", async () => {
    const me = await owner();
    const run = await started(me);
    const lease = (await takeLease({ workspaceId: me.workspaceId, runId: run.id }))!;
    await mine.mine(me);
    await guestFor(me, "-1 second");
    let deleted: Promise<boolean>;
    await lease.write(async (db) => {
      const { rows: [{ pid }] } = await db.query("select pg_backend_pid() as pid");
      deleted = deleteGuest(me.workspaceId);
      await waitedFor(pid);
      await db.query("select private.add_run_event($1, 'late', 'warning', '{}')", [run.id]);
    });
    expect(await deleted!).toBe(true);
    for (const [table, rows] of Object.entries(await rowsOf(me.workspaceId))) expect(rows, table).toBe(0);
  });
});

it("the scheduled job closes the owner's abandoned runs, each in its way", async () => {
  const me = await owner();
  const approved = await proposed(me, "payment-service");
  await decided(me, approved.id);
  const [recent, late] = [await proposed(me, "sign-in"), await proposed(me, "product-images")];
  const plain = await started(me, "order-jobs");
  // Its server stops after the search.
  const { model, requests } = scripted(everything, () => new Promise<never>(() => {}));
  const lost = advanceRun({ workspaceId: me.workspaceId, runId: plain.id }, { model, renewMs: 200 });
  await until(() => requests.length === 2);
  await silentFor(approved.id, "61 minutes");
  await pool().query("update public.runs set progress_at = now() - interval '25 hours', lease_until = null where id = $1", [plain.id]);
  await lost;
  for (const [{ id }, hours] of [[recent, 23], [late, 25]] as const) {
    await pool().query("update public.runs set created_at = now() - interval '30 hours', started_at = now() - interval '30 hours' where id = $1", [id]);
    await silentFor(id, `${hours} hours`);
    await pool().query("update public.approvals set created_at = now() - make_interval(hours => $2), expires_at = now() + make_interval(hours => 24 - $2) where run_id = $1", [id, hours]);
  }
  const evidence = (await readRun(me, plain.id)).evidence;
  expect(evidence.length).toBeGreaterThan(0);
  const untouched = async () => [await stored(recent.id), await proposalOf(recent.id), await readRun(me, recent.id)];
  const before = await untouched();

  const { rows: [job] } = await pool().query("select schedule, command, active from cron.job where jobname = 'opspilot-hourly'");
  expect(job).toEqual({ schedule: "7 * * * *", command: "call private.run_hourly_jobs()", active: true });
  expect(await byCron(job.command)).toMatchObject({ status: "succeeded" });

  expect(await stored(approved.id)).toMatchObject({ status: "completed", failure: null });
  expect(await ticketsOf(me)).toMatchObject([{ approval_id: (await proposalOf(approved.id)).id }]);
  expect(await readRun(me, plain.id)).toMatchObject({ status: "failed", failure: { code: "abandoned" }, evidence });
  expect(await untouched()).toEqual(before);
  expect(before[0]).toMatchObject({ status: "waiting_approval" });
  expect(await stored(late.id)).toMatchObject({ status: "completed", failure: null });
  expect(await proposalOf(late.id)).toMatchObject({ status: "expired" });
});

describe("what failed or refused guests leave behind", () => {
  const added: string[] = [];
  afterAll(() => pool().query("delete from auth.users where id = any ($1)", [added]));

  async function user(age: string, isAnonymous = true): Promise<string> {
    const { rows: [{ id }] } = await pool().query(
      `insert into auth.users (instance_id, id, aud, role, is_anonymous, created_at, updated_at)
       values ('00000000-0000-0000-0000-000000000000', gen_random_uuid(), 'authenticated', 'authenticated', $2, now() - $1::interval, now()) returning id`,
      [age, isAnonymous]);
    added.push(id);
    return id;
  }
  const left = async (ids: string[]) => (await pool().query("select id from auth.users where id = any ($1)", [ids])).rows.map(({ id }) => id);

  it("is deleted after an hour, and nobody else is", async () => {
    const old = await user("61 minutes");
    const [young, person] = [await user("59 minutes"), await user("1 year", false)];
    const [visitor, me] = [await owner(), await owner()];
    await guestFor(visitor, "1 hour");
    await pool().query("update auth.users set created_at = now() - interval '23 hours' where id = any ($1)", [[visitor.userId, me.userId]]);
    const hashes = ["old", "young"].map((name) => `${name}-${randomUUID()}`);
    await pool().query(
      `insert into public.guest_creation_attempts (address_hash, created_at)
       values ($1, now() - interval '61 minutes'), ($2, now() - interval '59 minutes')`, hashes);
    onTestFinished(async () => void (await pool().query("delete from public.guest_creation_attempts where address_hash = any ($1)", [hashes])));

    // Decided again for each user, and not only when the job collects them.
    for (const id of [young, person, visitor.userId, me.userId]) {
      expect((await pool().query("select private.delete_orphan_user($1) as deleted", [id])).rows).toEqual([{ deleted: false }]);
    }
    await hourly();
    expect((await left([old, young, person, visitor.userId, me.userId])).sort()).toEqual([young, person, visitor.userId, me.userId].sort());
    expect((await pool().query("select address_hash from public.guest_creation_attempts where address_hash = any ($1)", [hashes])).rows)
      .toEqual([{ address_hash: hashes[1] }]);
  });

  it("stays when it gets a workspace while the job waits", async () => {
    const id = await user("2 hours");
    let deleted: Promise<pg.QueryResult>;
    await alone(async (client) => {
      const { rows: [{ pid }] } = await client.query("select pg_backend_pid() as pid");
      await client.query("begin");
      const { rows: [workspace] } = await client.query("select id from private.create_workspace($1, 'guest')", [id]);
      deleted = pool().query("select private.delete_orphan_user($1) as deleted", [id]);
      await waitedFor(pid);
      await client.query("commit");
      expect((await deleted).rows).toEqual([{ deleted: false }]);
      expect(await exists(workspace.id)).toBe(true);
      await client.query("delete from public.workspaces where id = $1", [workspace.id]);
    });
  });
});

it("a large backlog of logs does not hold up the rest, also when the database stops the job", async () => {
  const me = await owner();
  const logs = 60_000;
  const project = await backlog(me, logs);
  // Slow, so that the job is stopped on any computer: 12 batches of a second.
  const slow = `test_${randomUUID().replaceAll("-", "")}`;
  await pool().query(`create function private.${slow}() returns trigger language plpgsql as 'begin perform pg_sleep(0.2); return old; end'`);
  onTestFinished(async () => {
    await pool().query(`drop trigger if exists ${slow} on public.log_events`);
    await pool().query(`drop function private.${slow}()`);
  });
  await pool().query(
    `create trigger ${slow} before delete on public.log_events for each row
     when (old.project_id = '${project}' and old.message::int % 1000 = 0) execute function private.${slow}()`);
  const visitor = await expiredGuest();
  const run = await started(me);
  await silentFor(run.id, "25 hours");

  await alone(async (client) => {
    await client.query("set statement_timeout = '7s'");
    await expect(client.query("call private.run_hourly_jobs()")).rejects.toMatchObject({ code: "57014" });
  });
  expect(await exists(visitor.workspaceId)).toBe(false);
  expect(await stored(run.id)).toMatchObject({ status: "failed", failure: "abandoned" });
  const left = await countIn("log_events", "project_id", project);
  expect(left).toBeGreaterThan(0);
  expect(left).toBeLessThan(logs);
});

it("each part of the job starts nothing new after its time", async () => {
  const [me, visitor] = [await owner(), await expiredGuest()];
  const run = await started(me);
  await silentFor(run.id, "25 hours");
  await alone(async (client) => {
    await client.query("call private.close_abandoned_runs('-1 second')");
    await client.query("call private.delete_expired_guests('-1 second')");
  });
  expect(await stored(run.id)).toMatchObject({ status: "queued" });
  expect(await exists(visitor.workspaceId)).toBe(true);
});

it("a finished investigation with its ticket is deleted with its guest", async () => {
  const me = await owner();
  await investigated(me);
  expect(await ticketsOf(me)).toHaveLength(1);
  await mine.mine(me);
  await guestFor(me, "-1 second");
  expect(await deleteGuest(me.workspaceId)).toBe(true);
  expect(await rowsOf(me.workspaceId)).toMatchObject({ tickets: 0, approvals: 0, runs: 0, evidence: 0 });
});
