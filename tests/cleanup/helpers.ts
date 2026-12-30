import { randomUUID } from "node:crypto";
import pg from "pg";
import { pool } from "@/server/db/privileged";
import type { Guest } from "../access/helpers";
import { until } from "../runs/helpers";

/** Runs SQL on a connection of its own, without the time limit of the app's pool. Resolves with the warnings. */
export async function alone(work: (client: pg.Client) => Promise<unknown>): Promise<string[]> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const warnings: string[] = [];
  client.on("notice", ({ message }) => warnings.push(message!));
  await client.connect();
  try {
    await work(client);
  } finally {
    await client.end();
  }
  return warnings;
}

export const hourly = () => alone((client) => client.query("call private.run_hourly_jobs()"));

/**
 * Changes a table that other tests are using. While such a change waits for its lock, everything else that needs the table
 * waits behind it, so it gives up quickly and tries again. Both statements are sent as one, which is one transaction.
 */
const change = (sql: string) =>
  until(() => pool().query(`select set_config('lock_timeout', '50ms', true); ${sql}`).then(() => true, async (error: { code?: string }) => {
    if (error.code !== "55P03") throw error;
    return false;
  }), 50_000);

/**
 * The hourly job works on the whole database, where other test files have expired guests of their own at the same time.
 * Until the returned function is called, the job fails to delete any guest that is not given to `mine`, and so leaves it
 * as it was. Everything else that deletes a workspace still works.
 */
export async function onlyMine() {
  const remove = async () => {
    await change("drop trigger if exists test_spares_others on public.workspaces");
    await pool().query("drop function if exists private.test_spares_others()");
    await pool().query("drop table if exists private.test_mine");
  };
  await remove();
  await pool().query("create table private.test_mine (id uuid primary key)");
  await pool().query(
    `create function private.test_spares_others() returns trigger language plpgsql as $$
     declare
       stack text;
     begin
       get diagnostics stack = pg_context;
       if stack like '%delete_expired_guest(%' and not exists (select 1 from private.test_mine where id = old.id) then
         raise exception 'belongs to another test';
       end if;
       return old;
     end $$`);
  await change("create trigger test_spares_others before delete on public.workspaces for each row execute function private.test_spares_others()");
  return {
    mine: async ({ workspaceId }: Pick<Guest, "workspaceId">) => void (await pool().query("insert into private.test_mine values ($1)", [workspaceId])),
    remove,
  };
}

/** Makes this workspace the one of a guest with this much time left, such as "-1 second". */
export const guestFor = ({ workspaceId }: Pick<Guest, "workspaceId">, left: string) =>
  pool().query("update public.workspaces set kind = 'guest', expires_at = clock_timestamp() + $2::interval where id = $1", [workspaceId, left]);

export const deleteGuest = async (workspaceId: string): Promise<boolean> =>
  (await pool().query("select private.delete_expired_guest($1) as deleted", [workspaceId])).rows[0].deleted;

/** Saved states of all runs of a workspace, also of runs that have no row any more. */
export const checkpointsOf = async (workspaceId: string): Promise<number> =>
  (await pool().query(
    `select count(*)::int as n from (
       select thread_id from langgraph.checkpoints union all select thread_id from langgraph.checkpoint_blobs
       union all select thread_id from langgraph.checkpoint_writes) saved
     where starts_with(thread_id, 'ws:' || $1)`, [workspaceId])).rows[0].n;

/** How many rows Supabase Auth has for a user, by table. */
export async function accountOf(userId: string): Promise<Record<string, number>> {
  const { rows: tables } = await pool().query(
    `select c.relname as name, a.attname as column from pg_class c join pg_attribute a on a.attrelid = c.oid
     where c.relnamespace = 'auth'::regnamespace and c.relkind = 'r' and (a.attname = 'user_id' or c.relname = 'users' and a.attname = 'id')`);
  const counts: Record<string, number> = {};
  for (const { name, column } of tables) {
    counts[name] = (await pool().query(`select count(*)::int as n from auth."${name}" where "${column}"::text = $1`, [userId])).rows[0].n;
  }
  return counts;
}

/** Runs a command once with pg_cron, as the schedule does. */
export async function byCron(command: string): Promise<{ status: string; return_message: string }> {
  const name = `test-${randomUUID()}`;
  const { rows: [{ id }] } = await pool().query("select cron.schedule($1, '1 seconds', $2) as id", [name, command]);
  const ended = "from cron.job_run_details where jobid = $1 and status in ('succeeded', 'failed')";
  try {
    await until(async () => (await pool().query(`select 1 ${ended}`, [id])).rowCount! > 0, 40_000);
  } finally {
    await pool().query("select cron.unschedule($1::text)", [name]);
  }
  return (await pool().query(`select status, return_message ${ended} order by runid limit 1`, [id])).rows[0];
}

/** Resolves once somebody waits for a lock that this connection holds. */
export const waitedFor = (pid: number) =>
  until(async () => (await pool().query("select 1 from pg_stat_activity where $1 = any (pg_blocking_pids(pid))", [pid])).rowCount! > 0);
