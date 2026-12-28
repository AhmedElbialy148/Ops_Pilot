import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { pool } from "@/server/db/privileged";
import { OTHER_POLICIES, ROWS, WITHOUT_WORKSPACE_ID } from "./fixtures";
import { current, HOST, newAddress, newGuest, readSession, removeCreatedGuests, type Guest } from "./helpers";

vi.mock("next/headers", async () => {
  const { current } = await import("./helpers");
  return { cookies: async () => current.browser };
});

type Db = Pick<PoolClient, "query">;
type Table = { name: string; columns: string[]; readable: string[]; scope: "id" | "workspace_id" | null };

/** Read from the catalog, so a table added by a later migration is covered without editing this file. */
async function listTables(db: Db = pool()): Promise<Table[]> {
  const { rows } = await db.query(
    `select c.relname as name, array_agg(a.attname::text order by a.attnum) as columns,
            coalesce(array_agg(a.attname::text) filter
              (where has_column_privilege('authenticated', c.oid, a.attnum, 'select')), '{}') as readable
     from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
     group by c.relname order by c.relname`,
  );
  return rows.map((row) => ({
    ...row,
    scope: row.name === "workspaces" ? "id" : row.columns.includes("workspace_id") ? "workspace_id" : null,
  }));
}

const MEMBERS_ONLY = "(workspace_id IN ( SELECT private.my_workspace_ids() AS my_workspace_ids))";

/** Rules every table, view and function in the exposed schema must follow. Returns one line per broken rule. */
async function brokenRules(db: Db): Promise<string[]> {
  const { rows } = await db.query(`
    with relations as (
      select c.oid, c.relname, c.relkind, c.relrowsecurity from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
    ), roles(role) as (values ('anon'), ('authenticated'))
    select relname || ': no row-level security' as problem from relations
      where relkind in ('r', 'p') and not relrowsecurity
    union all
    select relname || ': no policy' from relations r
      where relkind in ('r', 'p') and not exists (select 1 from pg_policy p where p.polrelid = r.oid)
    union all
    -- Compared as a whole: a condition can mention the workspace check and still let everyone in.
    select relname || ': policy "' || p.polname || '" is not an approved one'
      from relations r join pg_policy p on p.polrelid = r.oid
      where coalesce(pg_get_expr(p.polqual, p.polrelid), 'none') <> all (array['false', $1])
        and not coalesce($2::jsonb -> relname ? pg_get_expr(p.polqual, p.polrelid), false)
    union all
    select relname || ': no workspace_id column' from relations r
      where relkind in ('r', 'p') and relname <> all ($3::text[]) and not exists
        (select 1 from pg_attribute a where a.attrelid = r.oid and a.attname = 'workspace_id' and not a.attisdropped)
    union all
    select relname || ': ' || role || ' can write' from relations, roles
      where has_table_privilege(role, oid, 'insert, update, delete, truncate, references, trigger')
         or has_any_column_privilege(role, oid, 'insert, update, references')
    union all
    select relname || ': anon can read' from relations where has_any_column_privilege('anon', oid, 'select')
    union all
    select relname || ': a view skips row-level security' from relations
      where relkind in ('v', 'm', 'f') and has_any_column_privilege('authenticated', oid, 'select')
    union all
    select p.proname || ': ' || role || ' can call this function' from pg_proc p, roles
      where p.pronamespace = 'public'::regnamespace and has_function_privilege(role, p.oid, 'execute')
    order by 1`, [MEMBERS_ONLY, JSON.stringify(OTHER_POLICIES), WITHOUT_WORKSPACE_ID]);
  return rows.map((row) => row.problem);
}

/** Rows of `workspaceId` that this person's own token would show, using `db` so that uncommitted tables count. */
async function countAs(db: Db, guest: Guest, table: Table, workspaceId: string): Promise<number> {
  await db.query("select set_config('request.jwt.claims', $1, true)", [
    JSON.stringify({ sub: guest.userId, role: "authenticated" }),
  ]);
  await db.query("set local role authenticated");
  const { rows } = await db.query(
    `select count("${table.readable[0]}")::int as n from public."${table.name}" where "${table.scope}" = $1`,
    [workspaceId],
  );
  await db.query("reset role");
  return rows[0].n;
}

/** Checks real rows in every table members can read. An empty table proves nothing, so it is reported too. */
async function brokenVisibility(db: Db, owner: Guest, stranger: Guest): Promise<string[]> {
  const problems: string[] = [];
  for (const table of await listTables(db)) {
    if (table.readable.length === 0) continue;
    if (!table.scope) {
      problems.push(`${table.name}: readable, but has no workspace`);
      continue;
    }
    if ((await countAs(db, owner, table, owner.workspaceId)) === 0) {
      problems.push(`${table.name}: the owner sees no row; add a fixture in tests/access/fixtures.ts`);
    }
    if ((await countAs(db, stranger, table, owner.workspaceId)) > 0) {
      problems.push(`${table.name}: another guest sees rows`);
    }
  }
  return problems;
}

/** Runs `work` and undoes it. */
async function undone(work: (db: PoolClient) => Promise<void>) {
  const db = await pool().connect();
  try {
    await db.query("begin");
    await work(db);
  } finally {
    await db.query("rollback");
    db.release();
  }
}

function rest(guest: Guest, path: string, method = "GET", body?: unknown) {
  return fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
      authorization: `Bearer ${guest.token}`,
      "content-type": "application/json",
      prefer: "return=minimal",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Rows a guest can see in one workspace. A table they may not read at all counts as none. */
async function visibleRows(guest: Guest, table: Table, workspaceId: string): Promise<number> {
  if (table.readable.length === 0) {
    expect((await rest(guest, `${table.name}?select=*`)).status, table.name).toBe(403);
    return 0;
  }
  const filter = table.scope ? `&${table.scope}=eq.${workspaceId}` : "";
  const reply = await rest(guest, `${table.name}?select=${table.readable.join(",")}${filter}`);
  expect(reply.status, table.name).toBe(200);
  return ((await reply.json()) as unknown[]).length;
}

/** Everything stored in one workspace, read with full rights. */
async function snapshot(tables: Table[], workspaceId: string) {
  const stored: Record<string, unknown[]> = {};
  for (const { name, scope } of tables) {
    if (!scope) continue;
    const { rows } = await pool().query(
      `select to_jsonb(t) as row from public."${name}" t where "${scope}" = $1 order by 1`,
      [workspaceId],
    );
    stored[name] = rows.map(({ row }) => row);
  }
  return stored;
}

/** Tries to insert, update and delete in `workspaceId` on every table; each must be refused outright. */
async function expectWritesRefused(guest: Guest, tables: Table[], workspaceId: string) {
  const before = await snapshot(tables, workspaceId);
  for (const { name, columns, scope } of tables) {
    const column = scope ?? columns[0]!;
    const filter = scope ? `${scope}=eq.${workspaceId}` : `${column}=not.is.null`;
    const row = scope ? { [scope]: workspaceId } : {};
    const replies = {
      insert: await rest(guest, name, "POST", row),
      update: await rest(guest, `${name}?${filter}`, "PATCH", { [columns.at(-1)!]: null }),
      delete: await rest(guest, `${name}?${filter}`, "DELETE"),
    };
    for (const [operation, reply] of Object.entries(replies)) {
      // 42501 is Postgres's "permission denied", so this is not some other error passing as a refusal.
      expect(await reply.json(), `${operation} ${name}`).toMatchObject({ code: "42501" });
      expect(reply.status, `${operation} ${name}`).toBe(403);
    }
  }
  expect(await snapshot(tables, workspaceId)).toEqual(before);
}

let tables: Table[];
let a: Guest;
let b: Guest;

beforeAll(async () => {
  tables = await listTables();
  a = await newGuest(newAddress(), { example: true });
  b = await newGuest(newAddress(), { example: true });
  for (const guest of [a, b]) for (const row of ROWS) await pool().query(row, [guest.workspaceId]);
});
beforeEach(() => {
  current.browser = b.browser;
});
afterAll(removeCreatedGuests);

describe("the database rules", () => {
  it("hold for every table, view and function", async () => {
    expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(["memberships", "projects", "workspaces"]));
    expect(await brokenRules(pool())).toEqual([]);
  });

  it("are not weakened by a new object, and a careless one is reported", () =>
    undone(async (db) => {
      await db.query("create table public.probe_plain (id int)");
      await db.query("create function public.probe_function() returns int language sql as 'select 1'");
      // Nothing about rights: a new table or function starts closed to browser roles.
      expect(await brokenRules(db)).toEqual([
        "probe_plain: no policy", "probe_plain: no row-level security", "probe_plain: no workspace_id column",
      ]);
      await db.query("grant insert on public.probe_plain to authenticated");
      expect(await brokenRules(db)).toContain("probe_plain: authenticated can write");
    }));

  it.each([
    ["true", true],
    ["exists (select private.my_workspace_ids())", true],
    ["true or workspace_id in (select private.my_workspace_ids())", true],
    ["workspace_id in (select private.my_workspace_ids())", false],
  ])("judge a new table with the policy: %s", (using, leaks) =>
    undone(async (db) => {
      await db.query("create table public.probe (workspace_id uuid)");
      await db.query("alter table public.probe enable row level security");
      await db.query("grant select on public.probe to authenticated");
      await db.query(`create policy careless on public.probe for select to authenticated using (${using})`);
      expect(await brokenRules(db)).toEqual(leaks ? ['probe: policy "careless" is not an approved one'] : []);

      expect(await brokenVisibility(db, a, b)).toEqual([
        "probe: the owner sees no row; add a fixture in tests/access/fixtures.ts",
      ]);
      await db.query("insert into public.probe values ($1)", [a.workspaceId]);
      expect(await brokenVisibility(db, a, b)).toEqual(leaks ? ["probe: another guest sees rows"] : []);
    }));

  it("hide key hashes and the private schema", async () => {
    expect((await rest(b, "projects?select=key_hash")).status).toBe(403);
    expect((await rest(b, "rpc/create_workspace", "POST", { member_id: b.userId, member_kind: "owner" })).status).toBe(404);
    const { rows } = await pool().query(
      `select has_function_privilege('authenticated', 'private.create_workspace(uuid, text)', 'execute') as run,
              has_schema_privilege('anon', 'private', 'usage') as enter`,
    );
    expect(rows[0]).toEqual({ run: false, enter: false });
  });
});

describe("another guest's workspace", () => {
  it("shows no rows on any table, while its owner sees them", async () => {
    for (const table of tables) {
      if (table.scope) expect(await visibleRows(b, table, a.workspaceId), table.name).toBe(0);
    }
    await undone(async (db) => expect(await brokenVisibility(db, a, b)).toEqual([]));
    // The same through Supabase's API, for a table every workspace has.
    expect(await visibleRows(a, tables.find((t) => t.name === "projects")!, a.workspaceId)).toBe(1);
  });

  it("has incidents that look the same as ones that do not exist, on the page and in the API", async () => {
    const { rows } = await pool().query("select id from public.incidents where workspace_id = $1 order by number desc", [a.workspaceId]);
    const theirs: string = rows[0].id;
    const incident = await import("@/app/api/incidents/[id]/route");
    const { default: IncidentPage } = await import("@/app/(console)/incidents/[id]/page");
    const url = (id: string) => `https://${HOST}/api/incidents/${encodeURIComponent(id)}`;
    const params = (id: string) => ({ params: Promise.resolve({ id }) });
    const get = (id: string) => incident.GET(new Request(url(id)), params(id));
    const close = (id: string) =>
      incident.PATCH(new Request(url(id), {
        method: "PATCH",
        headers: { host: HOST, origin: `https://${HOST}` },
        body: JSON.stringify({ status: "closed", expectedStatus: "open" }),
      }), params(id));

    const before = await snapshot(tables, a.workspaceId);
    const missing = { status: 404, body: { code: "not_found", detail: "Incident not found." } };
    for (const id of [theirs, randomUUID(), "not-an-id", "' or 1=1 --"]) {
      for (const reply of [await get(id), await close(id)]) {
        expect({ status: reply.status, body: await reply.json() }, id).toMatchObject(missing);
      }
      await expect(IncidentPage(params(id)), id).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    }
    expect(await snapshot(tables, a.workspaceId)).toEqual(before);

    const { GET: list } = await import("@/app/api/incidents/route");
    const listed = async () => (await (await list(new Request(`https://${HOST}/api/incidents`))).json()).items.map((item: { id: string }) => item.id);
    for (const { id } of rows) expect(await listed()).not.toContain(id);
    // Its owner does reach it.
    current.browser = a.browser;
    expect((await get(theirs)).status).toBe(200);
    // The new one first, then the recorded example.
    expect(rows).toHaveLength(2);
    expect(await listed()).toEqual(rows.map((row) => row.id));
    await expect(IncidentPage(params(theirs))).resolves.toBeTruthy();
  });

  it("has tickets that look the same as ones that do not exist, and that nobody else can change", async () => {
    const ticketsOf = async (guest: Guest) => (await pool().query("select id, number from public.tickets where workspace_id = $1", [guest.workspaceId])).rows;
    const [theirs, mine] = [(await ticketsOf(a))[0], (await ticketsOf(b))[0]];
    const { PATCH } = await import("@/app/api/tickets/[id]/route");
    const { GET } = await import("@/app/api/tickets/route");
    const { default: TicketPage } = await import("@/app/(console)/tickets/[id]/page");
    const params = (id: string) => ({ params: Promise.resolve({ id }) });
    const change = (id: string, body: object) =>
      PATCH(new Request(`https://${HOST}/api/tickets/x`, {
        method: "PATCH", headers: { host: HOST, origin: `https://${HOST}` }, body: JSON.stringify({ version: 1, ...body }),
      }), params(id));

    const before = [await snapshot(tables, a.workspaceId), await snapshot(tables, b.workspaceId)];
    for (const id of [theirs.id, randomUUID(), "not-an-id", "' or 1=1 --", String(mine.number)]) {
      for (const body of [{ status: "done" }, { title: "Mine now" }, { beforeId: null }]) {
        const reply = await change(id, body);
        expect({ status: reply.status, body: await reply.json() }, id).toMatchObject({ status: 404, body: { code: "not_found", detail: "Ticket not found." } });
      }
      if (id !== String(mine.number)) await expect(TicketPage(params(id)), id).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    }
    // Nor can an own ticket be tied to other work.
    for (const field of ["approvalId", "workspaceId", "incidentId"]) {
      const reply = await change(mine.id, { status: "done", [field]: randomUUID() });
      expect({ status: reply.status, body: await reply.json() }, field).toMatchObject({ status: 422, body: { errors: [{ field }] } });
    }
    expect((await change(mine.id, { beforeId: theirs.id })).status).toBe(422);
    expect([await snapshot(tables, a.workspaceId), await snapshot(tables, b.workspaceId)]).toEqual(before);

    const read = async (query = "") => (await GET(new Request(`https://${HOST}/api/tickets${query}`))).text();
    for (const query of ["", "?view=board"]) {
      expect(await read(query)).toContain(mine.id);
      expect(await read(query)).not.toContain(theirs.id);
    }
    // A number in the address means the own ticket. Its owner does reach the other one.
    await expect(TicketPage(params(String(theirs.number)))).rejects.toMatchObject({ digest: expect.stringContaining(`/tickets/${mine.id}`) });
    current.browser = a.browser;
    await expect(TicketPage(params(theirs.id))).resolves.toBeTruthy();
    expect((await change(theirs.id, { title: "Mine" })).status).toBe(200);
  });

  it("cannot be written on any table", async () => {
    await expectWritesRefused(b, tables, a.workspaceId);
  });
});

describe("a guest's own workspace", () => {
  it("cannot be written directly on any table", async () => {
    await expectWritesRefused(b, tables, b.workspaceId);
  });

  it("cannot be turned into an owner workspace or extended", async () => {
    const before = await snapshot(tables, b.workspaceId);
    const replies = [
      await rest(b, `memberships?user_id=eq.${b.userId}`, "PATCH", { role: "owner" }),
      await rest(b, `workspaces?id=eq.${b.workspaceId}`, "PATCH", { expires_at: "2099-01-01T00:00:00Z" }),
      await rest(b, "memberships", "POST", { workspace_id: a.workspaceId, user_id: b.userId, role: "owner" }),
    ];
    expect(replies.map((r) => r.status)).toEqual([403, 403, 403]);
    expect(await snapshot(tables, b.workspaceId)).toEqual(before);
  });
});

describe("an expired guest", () => {
  it("is refused one second after the end, by the app and by direct reads", async () => {
    const guest = await newGuest();
    const setExpiry = (offset: string) =>
      pool().query("update public.workspaces set expires_at = now() + $2::interval where id = $1", [guest.workspaceId, offset]);

    await setExpiry("1 minute");
    expect((await readSession()).status).toBe(200);
    expect(await visibleRows(guest, tables.find((t) => t.name === "projects")!, guest.workspaceId)).toBe(1);

    await setExpiry("-1 second");
    const reply = await readSession();
    expect(reply.status).toBe(401);
    expect(await reply.json()).toMatchObject({ code: "workspace_expired" });
    for (const table of tables) expect(await visibleRows(guest, table, guest.workspaceId), table.name).toBe(0);
  });
});
