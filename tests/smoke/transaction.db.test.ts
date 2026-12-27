import { expect, it } from "vitest";
import { pool, transaction } from "@/server/db/privileged";

it("rolls back when the work fails", async () => {
  await expect(
    transaction(async (client) => {
      await client.query("create table public.rollback_probe (id int)");
      throw new Error("stop");
    }),
  ).rejects.toThrow("stop");
  const { rows } = await pool().query("select to_regclass('public.rollback_probe') as found");
  expect(rows[0].found).toBeNull();
});

// An unhandled "error" event would make Vitest fail the whole run.
it("rejects, without crashing, when its connection is lost", async () => {
  await expect(
    transaction(async (client) => {
      const { rows } = await client.query("select pg_backend_pid() as pid");
      await pool().query("select pg_terminate_backend($1)", [rows[0].pid]);
      await new Promise((done) => setTimeout(done, 200));
      await client.query("select 1");
    }),
  ).rejects.toThrow();
  expect((await pool().query("select 1 as ok")).rows[0].ok).toBe(1);
});
