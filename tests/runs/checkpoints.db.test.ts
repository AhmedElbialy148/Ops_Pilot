import { randomUUID } from "node:crypto";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { expect, it } from "vitest";
import { pool } from "@/server/db/privileged";

/** Everything about the tables of one schema that the library relies on. */
async function describeSchema(schema: string) {
  const { rows: columns } = await pool().query(
    `select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns
     where table_schema = $1 order by table_name, ordinal_position`, [schema]);
  const { rows: keys } = await pool().query(
    `select conrelid::regclass::text as name, pg_get_constraintdef(oid) as rule from pg_constraint
     where connamespace = $1::regnamespace and contype <> 'n' order by 1, 2`, [schema]);
  const { rows: versions } = await pool().query(`select v from ${schema}.checkpoint_migrations order by v`);
  return { columns, keys: keys.map(({ name, rule }) => [name.replace(`${schema}.`, ""), rule]), versions };
}

it("the migration creates what the installed library would set up itself", async () => {
  const schema = `setup_${randomUUID().slice(0, 8)}`;
  try {
    await new PostgresSaver(pool(), undefined, { schema }).setup();
    expect(await describeSchema("langgraph")).toEqual(await describeSchema(schema));
  } finally {
    await pool().query(`drop schema if exists ${schema} cascade`);
  }
});

it("no browser role can reach the saved states, not even through Supabase's API", async () => {
  const { rows } = await pool().query(
    `select role, has_schema_privilege(role, 'langgraph', 'usage, create') as enter,
            bool_or(has_table_privilege(role, t.oid, 'select, insert, update, delete, truncate, references, trigger')) as use
     from unnest(array['anon', 'authenticated', 'service_role']) role, pg_class t
     where t.relnamespace = 'langgraph'::regnamespace and t.relkind = 'r' group by role`);
  expect(rows).toHaveLength(3);
  for (const row of rows) expect(row).toMatchObject({ enter: false, use: false });
  const reply = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/checkpoints?select=*`, {
    headers: { apikey: process.env.SUPABASE_SECRET_KEY!, "accept-profile": "langgraph" },
  });
  expect(reply.status).toBe(406);
});
