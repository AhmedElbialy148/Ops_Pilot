import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { removeCreatedGuests, type Guest } from "../access/helpers";
import { as, guest, investigated, owner, until } from "../runs/helpers";
import { connected, countIn, ingest, makeLogs, projectsOf } from "./helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

const hourly = () => pool().query("call private.run_hourly_jobs()");
const demoOf = async (member: Guest): Promise<string> =>
  (await pool().query("select id from public.projects where workspace_id = $1 and kind = 'demo'", [member.workspaceId])).rows[0].id;

/** One log, one change and one batch ID that arrived at each of these ages, such as "2 days". Named after their age. */
async function arrived(project: string, ...ages: string[]) {
  for (const age of ages) {
    await pool().query("select private.store_batch($1, $2, $3, $4)", [
      project, age,
      JSON.stringify([{ timestamp: new Date().toISOString(), level: "info", service: "web", message: age }]),
      JSON.stringify([{ timestamp: new Date().toISOString(), service: "web", kind: "other", reference: "1", summary: age }]),
    ]);
    for (const [table, column] of [["log_events", "message"], ["change_events", "summary"], ["intake_batches", "batch_id"]]) {
      await pool().query(`update public.${table} set received_at = clock_timestamp() - $2::interval where project_id = $1 and ${column} = $2`, [project, age]);
    }
  }
}
const kept = async (project: string) => {
  const list = async (table: string, column: string) =>
    (await pool().query(`select ${column} as age from public.${table} where project_id = $1 order by received_at desc`, [project])).rows.map(({ age }) => age);
  return { logs: await list("log_events", "message"), changes: await list("change_events", "summary"), batches: await list("intake_batches", "batch_id") };
};

const AGES = ["1 hour", "2 days 23 hours", "3 days 1 hour", "6 days 23 hours", "7 days 1 hour", "29 days 23 hours", "30 days 1 hour"];
const upTo = (age: string) => AGES.slice(0, AGES.indexOf(age) + 1);

describe("the hourly job", () => {
  it("deletes logs and changes by the time of arrival, after the days that each project chose, and batch IDs after 7", async () => {
    const me = await owner();
    const [three, thirty] = [await connected(me, { logRetentionDays: 3 }), await connected(me, { logRetentionDays: 30 })];
    for (const { id } of [three, thirty]) await arrived(id, ...AGES);
    await hourly();
    expect(await kept(three.id)).toEqual({ logs: upTo("2 days 23 hours"), changes: upTo("2 days 23 hours"), batches: upTo("6 days 23 hours") });
    expect(await kept(thirty.id)).toEqual({ logs: upTo("29 days 23 hours"), changes: upTo("29 days 23 hours"), batches: upTo("6 days 23 hours") });
    // Fewer days apply at the next run.
    await projectsOf(me).change(thirty.id, { logRetentionDays: 1 });
    await hourly();
    expect((await kept(thirty.id)).logs).toEqual(["1 hour"]);
  });

  it("deletes the demo shop's logs in the owner's workspace after 7 days, and nothing of a guest", async () => {
    const [me, visitor] = [await owner(), await guest()];
    const [shop, theirs] = [await demoOf(me), await demoOf(visitor)];
    for (const id of [shop, theirs]) await arrived(id, ...AGES);
    await hourly();
    expect(await kept(shop)).toEqual({ logs: upTo("6 days 23 hours"), changes: AGES, batches: AGES });
    expect(await kept(theirs)).toEqual({ logs: AGES, changes: AGES, batches: AGES });
  });

  it("keeps an incident, its investigation and the evidence that it copied", async () => {
    const me = await owner();
    const { id: runId, incidentId } = await investigated(me);
    const project = await demoOf(me);
    await pool().query("update public.projects set kind = 'real', log_retention_days = 3 where id = $1", [project]);
    for (const table of ["log_events", "change_events"]) {
      await pool().query(`update public.${table} set received_at = received_at - interval '4 days', occurred_at = occurred_at - interval '4 days' where project_id = $1`, [project]);
    }
    const read = async () => (await as(me).read(runId)).json();
    const before = await read();
    expect(before.evidence.filter(({ kind }: { kind: string }) => kind === "log").length).toBeGreaterThan(0);
    await hourly();
    expect(await countIn("log_events", "project_id", project)).toBe(0);
    expect(await read()).toEqual(before);
    expect(await countIn("incidents", "id", incidentId)).toBe(1);
  });

  it("works in small batches that wait for nobody and hold nobody up", async () => {
    const me = await owner();
    const app = await connected(me, { logRetentionDays: 1 });
    await pool().query(
      `insert into public.log_events (workspace_id, project_id, service, level, message, occurred_at, received_at)
       select $1, $2, 'web', 'info', n::text, now(), now() - interval '2 days' from generate_series(1, 1050) n`, [me.workspaceId, app.id]);
    const { rows: [{ deleted }] } = await pool().query("select private.delete_older('log_events', $1, now() - interval '1 day', 100) as deleted", [app.id]);
    expect(deleted).toBe(100);

    // A batch that is being stored, and someone who holds one expired log.
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query("begin");
      await holder.query("select private.lock_project($1)", [app.id]);
      const { rows: [{ id }] } = await holder.query("select id from public.log_events where project_id = $1 limit 1 for update", [app.id]);
      await pool().query("call private.delete_expired_data(100)");
      expect((await pool().query("select id from public.log_events where project_id = $1", [app.id])).rows).toEqual([{ id }]);
    } finally {
      await holder.query("rollback");
      await holder.end();
    }
    await hourly();
    expect(await countIn("log_events", "project_id", app.id)).toBe(0);
  });

  it("goes on while batches arrive, and none of them is lost", async () => {
    const me = await owner();
    const app = await connected(me, { logRetentionDays: 1 });
    await pool().query(
      `insert into public.log_events (workspace_id, project_id, service, level, message, occurred_at, received_at)
       select $1, $2, 'web', 'info', 'old', now(), now() - interval '2 days' from generate_series(1, 20000)`, [me.workspaceId, app.id]);
    const [, ...replies] = await Promise.all([
      pool().query("call private.delete_expired_data(500)"),
      ...Array.from({ length: 20 }, () => ingest(app.newKey, { batchId: randomUUID(), logs: makeLogs(5) })),
    ]);
    expect(replies.map(({ status }) => status)).toEqual(Array(20).fill(202));
    expect(await countIn("log_events", "project_id", app.id)).toBe(100);
  });
});

describe("the schedule", () => {
  it("runs every hour, and pg_cron can run the job", async () => {
    const { rows } = await pool().query("select schedule, command, active from cron.job where jobname = 'opspilot-hourly'");
    expect(rows).toEqual([{ schedule: "7 * * * *", command: "call private.run_hourly_jobs()", active: true }]);
    const app = await connected(await owner(), { logRetentionDays: 1 });
    await arrived(app.id, "1 hour", "2 days");
    const name = `test-${randomUUID()}`;
    const { rows: [{ id }] } = await pool().query("select cron.schedule($1, '1 seconds', $2) as id", [name, rows[0].command]);
    try {
      await until(async () => (await pool().query("select 1 from cron.job_run_details where jobid = $1 and status in ('succeeded', 'failed')", [id])).rowCount! > 0, 15_000);
    } finally {
      await pool().query("select cron.unschedule($1::text)", [name]);
    }
    const { rows: [run] } = await pool().query("select status, return_message from cron.job_run_details where jobid = $1 and status in ('succeeded', 'failed') order by runid limit 1", [id]);
    expect(run).toMatchObject({ status: "succeeded" });
    expect((await kept(app.id)).logs).toEqual(["1 hour"]);
  });

  it("does not stop the migration where pg_cron cannot be used", async () => {
    const migration = readFileSync(new URL("../../supabase/migrations/20261228050000_connected_apps.sql", import.meta.url), "utf8").replaceAll("\r\n", "\n");
    const block = migration.slice(migration.lastIndexOf("do $$"));
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    const notices: string[] = [];
    client.on("notice", ({ message }) => notices.push(message!));
    await client.connect();
    try {
      // As if the server did not have it, and as if it refused.
      for (const [from, to] of [["name = 'pg_cron'", "name = 'missing'"], ["'7 * * * *'", "'never'"]] as const) {
        expect(block).toContain(from);
        await client.query(block.replace(from, to));
      }
    } finally {
      await client.end();
    }
    expect(notices).toEqual([
      expect.stringContaining("pg_cron is missing"), expect.stringContaining("already exists"), expect.stringContaining("could not be scheduled"),
    ]);
    expect((await pool().query("select schedule from cron.job where jobname = 'opspilot-hourly'")).rows).toEqual([{ schedule: "7 * * * *" }]);
  });

  it("cannot be used by browser roles", async () => {
    const { rows } = await pool().query(
      `select p.proname, role from pg_proc p, unnest(array['anon', 'authenticated']) role
       where p.pronamespace = 'private'::regnamespace and p.proname <> 'my_workspace_ids' and has_function_privilege(role, p.oid, 'execute')`);
    expect(rows).toEqual([]);
  });
});
