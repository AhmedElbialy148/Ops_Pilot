import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { deleteProject, type ProjectWithKey } from "@/server/projects/projects";
import { advanceRun } from "@/server/runs/execute";
import { updateTicket } from "@/server/tickets/update";
import { Browser, removeCreatedGuests, type Guest } from "../access/helpers";
import { conclude, done, scripted } from "../agent/helpers";
import { as, asked, failure, guest, investigated, owner, proposed, readRun, savedStates, started, stored, until } from "../runs/helpers";
import { seedTickets } from "../tickets/seed";
import { connected, contents, countIn, ingest, makeLogs, projectsOf, readProject, tablesWith } from "./helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

const answer = async (reply: Response) => ({ status: reply.status, body: reply.status === 204 ? null : await reply.json() });
const demoOf = async (member: Guest): Promise<string> =>
  (await pool().query("select id from public.projects where workspace_id = $1 and kind = 'demo'", [member.workspaceId])).rows[0].id;
const audits = async (member: Guest, id: string) =>
  (await pool().query("select action, actor_id from public.audit_events where workspace_id = $1 and subject_id = $2 order by id", [member.workspaceId, id])).rows;

describe("who may use projects", () => {
  let me: Guest;
  let other: Guest;
  let app: ProjectWithKey;
  let theirs: ProjectWithKey;
  beforeAll(async () => {
    me = await owner();
    other = await owner();
    app = await connected(me);
    theirs = await connected(other);
  });

  /** Every operation on this project, each with input that would work for its owner. */
  const everything = (member: Pick<Guest, "browser">, id: string, name: string, headers?: Record<string, string>) => {
    const api = projectsOf(member);
    return {
      change: () => api.change(id, { windowMinutes: 9 }, headers), rotate: () => api.rotate(id, headers),
      revoke: () => api.revoke(id, headers), remove: () => api.remove(id, { name }, headers),
    };
  };

  it("a guest gets 403 on every operation, also for their own demo shop and for invalid input", async () => {
    const visitor = await guest();
    const before = [await contents(visitor.workspaceId), await contents(me.workspaceId)];
    const api = projectsOf(visitor);
    const replies = [
      await api.list(), await api.create({ name: "Mine", logRetentionDays: 7 }), await api.create("{"),
      ...await Promise.all([await demoOf(visitor), app.id, "not-an-id"].flatMap((id) => Object.values(everything(visitor, id, "Demo shop")).map((act) => act()))),
    ];
    for (const reply of replies) expect(await answer(reply)).toMatchObject({ status: 403, body: { code: "forbidden", detail: "Only the owner can do this." } });
    expect([await contents(visitor.workspaceId), await contents(me.workspaceId)]).toEqual(before);
  });

  it("someone who is not signed in gets 401, and another site 403", async () => {
    const before = await contents(me.workspaceId);
    const stranger = { browser: new Browser() };
    expect((await projectsOf(stranger).list()).status).toBe(401);
    expect((await projectsOf(stranger).create({ name: "x", logRetentionDays: 7 })).status).toBe(401);
    for (const act of Object.values(everything(stranger, app.id, app.name))) expect((await act()).status).toBe(401);
    for (const origin of ["https://evil.example", ""]) {
      expect((await projectsOf(me).create({ name: "x", logRetentionDays: 7 }, { origin })).status).toBe(403);
      for (const act of Object.values(everything(me, app.id, app.name, { origin }))) expect((await act()).status).toBe(403);
    }
    expect(await contents(me.workspaceId)).toEqual(before);
  });

  it("another owner gets the same 404 as for a project that does not exist", async () => {
    const before = await contents(other.workspaceId);
    for (const id of [theirs.id, randomUUID(), "not-an-id", "' or 1=1 --"]) {
      for (const [name, act] of Object.entries(everything(me, id, theirs.name))) {
        expect(await answer(await act()), `${name} ${id}`).toMatchObject({ status: 404, body: { code: "not_found", detail: "Project not found." } });
      }
    }
    expect(await contents(other.workspaceId)).toEqual(before);
    const listed = (await answer(await projectsOf(me).list())).body.items;
    expect(listed.map(({ id }: { id: string }) => id)).toEqual([app.id, await demoOf(me)]);
    // Its owner may.
    expect((await everything(other, theirs.id, theirs.name).change()).status).toBe(200);
  });
});

describe("a project", () => {
  it("is created with a key that is shown once, and a rule", async () => {
    const me = await owner();
    const reply = await projectsOf(me).create({ name: "  My shop ", logRetentionDays: 3 });
    expect(reply.headers.get("cache-control")).toContain("no-store");
    const { status, body } = await answer(reply);
    expect(status).toBe(201);
    const { newKey, ...project } = body;
    expect(newKey).toMatch(/^op_live_[\w-]{43}$/);
    expect(project).toEqual({
      id: expect.any(String), name: "My shop", kind: "real", createdAt: expect.any(String), errorThreshold: 10, windowMinutes: 5, logRetentionDays: 3,
      key: { prefix: newKey.slice(0, 12), createdAt: expect.any(String) }, lastLogAt: null, today: { logs: 0, errors: 0, changes: 0 },
      limits: { logsPerDay: 50_000, storedBytes: 0, maxBytes: 200 * 1024 * 1024 }, refused: null, activeIncidents: 0, aiAllowed: false, aiAskAgain: false,
    });
    expect(await readProject(me, project.id)).toEqual(project);
    expect(await audits(me, project.id)).toEqual([{ action: "project_created", actor_id: me.userId }]);
  });

  it("needs a name and a chosen retention, and takes nothing that the server decides", async () => {
    const me = await owner();
    const before = await contents(me.workspaceId);
    const good = { name: "App", logRetentionDays: 7 };
    const cases: [string, unknown][] = [
      ["logRetentionDays", { name: "App" }], ["logRetentionDays", { ...good, logRetentionDays: null }], ["logRetentionDays", { ...good, logRetentionDays: 0 }],
      ["logRetentionDays", { ...good, logRetentionDays: 31 }], ["logRetentionDays", { ...good, logRetentionDays: 1.5 }], ["logRetentionDays", { ...good, logRetentionDays: "7" }],
      ["name", { logRetentionDays: 7 }], ["name", { ...good, name: "  " }], ["name", { ...good, name: "x".repeat(101) }], ["name", { ...good, name: "a\u0000b" }],
      ["name", { ...good, name: "Demo shop" }],
      ["errorThreshold", { ...good, errorThreshold: 0 }], ["errorThreshold", { ...good, errorThreshold: 1_001 }],
      ["windowMinutes", { ...good, windowMinutes: 0 }], ["windowMinutes", { ...good, windowMinutes: 61 }],
      ...["kind", "key", "keyHash", "aiAllowed", "workspaceId", "id"].map((field): [string, unknown] => [field, { ...good, [field]: "real" }]),
    ];
    for (const [field, body] of cases) {
      expect(await answer(await projectsOf(me).create(body)), JSON.stringify(body)).toMatchObject({ status: 422, body: { code: "validation", errors: [{ field }] } });
    }
    expect(await contents(me.workspaceId)).toEqual(before);
    // The database refuses it as well.
    await expect(pool().query("insert into public.projects (workspace_id, name, kind) values ($1, 'x', 'real')", [me.workspaceId]))
      .rejects.toMatchObject({ constraint: "real_projects_choose_retention" });
    // Names are unique in a workspace only.
    expect((await projectsOf(me).create(good)).status).toBe(201);
    expect((await projectsOf(me).create(good)).status).toBe(422);
    expect((await projectsOf(await owner()).create(good)).status).toBe(201);
  });

  it("can be changed, field by field, within the same limits", async () => {
    const me = await owner();
    const app = await connected(me, { name: "Before" });
    await connected(me, { name: "Taken" });
    const change = async (body: unknown) => answer(await projectsOf(me).change(app.id, body));
    expect(await change({ errorThreshold: 1_000, windowMinutes: 60 })).toMatchObject({ status: 200, body: { name: "Before", errorThreshold: 1_000, windowMinutes: 60, logRetentionDays: 14 } });
    expect(await change({ name: "After", logRetentionDays: 1 })).toMatchObject({ status: 200, body: { name: "After", errorThreshold: 1_000, logRetentionDays: 1 } });
    const saved = await readProject(me, app.id);
    for (const body of [{}, { name: "Taken" }, { errorThreshold: 1_001 }, { windowMinutes: 61 }, { logRetentionDays: 31 }, { logRetentionDays: null }, { aiAllowed: true }, { key: "x" }]) {
      expect((await change(body)).status, JSON.stringify(body)).toBe(422);
    }
    expect(await readProject(me, app.id)).toEqual(saved);
    expect((await audits(me, app.id)).map(({ action }) => action)).toEqual(["project_created", "project_changed", "project_changed"]);
  });

  it("uses its new rule for the next batch", async () => {
    const me = await owner();
    const app = await connected(me);
    await ingest(app.newKey, { batchId: "a", logs: makeLogs(2) });
    await projectsOf(me).change(app.id, { errorThreshold: 3 });
    expect((await readProject(me, app.id)).activeIncidents).toBe(0);
    await ingest(app.newKey, { batchId: "b", logs: makeLogs(1) });
    expect((await readProject(me, app.id)).activeIncidents).toBe(1);
  });

  it("records each change of its key, without the key", async () => {
    const me = await owner();
    const app = await connected(me);
    expect((await projectsOf(me).rotate(app.id)).status).toBe(201);
    expect((await projectsOf(me).revoke(app.id)).status).toBe(204);
    expect((await projectsOf(me).revoke(app.id)).status).toBe(204);
    expect((await readProject(me, app.id)).key).toBeNull();
    expect((await audits(me, app.id)).map(({ action }) => action)).toEqual(["project_created", "project_key_created", "project_key_revoked"]);
  });
});

it("the demo shop's rule can be changed by the owner, and nothing else", async () => {
  const me = await owner();
  const id = await demoOf(me);
  const api = projectsOf(me);
  const before = await contents(me.workspaceId);
  for (const reply of [await api.change(id, { name: "x" }), await api.change(id, { logRetentionDays: 3 }), await api.rotate(id), await api.revoke(id), await api.remove(id, { name: "Demo shop" })]) {
    expect(await answer(reply)).toMatchObject({ status: 403, body: { code: "forbidden" } });
  }
  expect(await contents(me.workspaceId)).toEqual(before);
  await expect(pool().query("update public.projects set key_hash = 'x', key_prefix = 'x', key_created_at = now() where id = $1", [id]))
    .rejects.toMatchObject({ constraint: "only_real_projects_have_a_key" });
  expect(await answer(await api.change(id, { errorThreshold: 5 }))).toMatchObject({ status: 200, body: { kind: "demo", errorThreshold: 5, logRetentionDays: null } });
});

/**
 * Turns the demo shop into a connected app, with all that it has, and gives the workspace a new shop. The recorded
 * investigations and tickets of the shop are then those of a real project.
 */
async function turnReal(member: Guest, name = "Real app"): Promise<string> {
  const id = await demoOf(member);
  await pool().query("update public.projects set kind = 'real', name = $2, log_retention_days = 7, ai_allowed = true, ai_consent_provider = 'google' where id = $1", [id, name]);
  await pool().query("insert into public.projects (workspace_id, name, kind) values ($1, 'Demo shop', 'demo')", [member.workspaceId]);
  return id;
}

/** Rows that belong to the project itself, to its incidents, their investigations or their runs, by table. */
async function leftOf(before: { project: string; incidents: string[]; investigations: string[]; runs: string[] }): Promise<Record<string, number>> {
  const left: Record<string, number> = {};
  const owners = [["project_id", [before.project]], ["incident_id", before.incidents], ["investigation_id", before.investigations], ["run_id", before.runs]] as const;
  for (const [column, ids] of owners) {
    for (const table of await tablesWith(column)) for (const id of ids) left[table] = (left[table] ?? 0) + (await countIn(table, column, id));
  }
  for (const run of before.runs) left.checkpoints = (left.checkpoints ?? 0) + (await savedStates(run));
  return left;
}
async function belongings(project: string) {
  const ids = async (sql: string, value: unknown) => (await pool().query(sql, [value])).rows.map(({ id }) => id as string);
  const incidents = await ids("select id from public.incidents where project_id = $1", project);
  const investigations = await ids("select id from public.investigations where incident_id = any ($1)", incidents);
  return { project, incidents, investigations, runs: await ids("select id from public.runs where investigation_id = any ($1)", investigations) };
}

describe("deleting a project", () => {
  it("needs its exact name, and changes nothing without it", async () => {
    const me = await owner();
    const app = await connected(me);
    const before = await contents(me.workspaceId);
    for (const body of [{}, { name: "" }, { name: app.name.toLowerCase() }, { name: `${app.name}!` }, { name: app.name, force: true }]) {
      expect((await projectsOf(me).remove(app.id, body)).status, JSON.stringify(body)).toBe(422);
    }
    expect((await projectsOf(me).remove(app.id, "")).status).toBe(400);
    expect(await contents(me.workspaceId)).toEqual(before);
    expect((await ingest(app.newKey, { batchId: "a", logs: makeLogs(1) })).status).toBe(202);
  });

  it("leaves nothing of it while one of its runs is active, and that run writes nothing more", async () => {
    const me = await owner();
    // Something in every table: a finished investigation with a ticket, a question, a waiting proposal and an active run.
    const first = await investigated(me);
    const question = await asked(me, first.investigationId, "Why?");
    await advanceRun({ workspaceId: me.workspaceId, runId: question.id });
    await proposed(me, "sign-in");
    const active = await started(me, "order-jobs");
    const id = await turnReal(me);
    await pool().query("insert into public.run_streams (workspace_id, run_id, expires_at) values ($1, $2, now() + interval '1 minute')", [me.workspaceId, active.id]);
    const { newKey } = await (await projectsOf(me).rotate(id)).json();
    await ingest(newKey, { batchId: "a", logs: makeLogs(1) });
    // Two others that must not change: one in this workspace and one elsewhere.
    await started(me, "payment-service");
    await ingest((await connected(me, { name: "Neighbour" })).newKey, { batchId: "a", logs: makeLogs(10) });
    const elsewhere = await owner();
    await proposed(elsewhere);

    // The run waits for the model, in the middle of its work, when the project goes.
    let go = () => {};
    const { model, requests } = scripted(
      () => new Promise((resolve) => (go = () => resolve(done()))), () => conclude());
    const working = advanceRun({ workspaceId: me.workspaceId, runId: active.id }, { model });
    await until(() => requests.length === 1);

    const mine = await belongings(id);
    const before = await leftOf(mine);
    // Otherwise a zero below would prove nothing.
    for (const [table, rows] of Object.entries(before)) expect(rows, table).toBeGreaterThan(0);
    const rest = async () => {
      const all = await contents(me.workspaceId);
      const isMine = (row: unknown) => [mine.project, ...mine.incidents, ...mine.investigations, ...mine.runs].some((one) => JSON.stringify(row).includes(one));
      return Object.fromEntries(Object.entries(all).map(([table, rows]) => [table, rows.filter((row) => !isMine(row))]));
    };
    const [others, foreign] = [await rest(), await contents(elsewhere.workspaceId)];

    expect((await projectsOf(me).remove(id, { name: "Real app" })).status).toBe(204);
    const nothing = Object.fromEntries(Object.keys(before).map((table) => [table, 0]));
    expect(await leftOf(mine)).toEqual(nothing);
    expect(await rest()).toEqual(others);
    expect(await contents(elsewhere.workspaceId)).toEqual(foreign);

    go();
    await working;
    expect(await leftOf(mine)).toEqual(nothing);
    expect(await stored(active.id)).toBeUndefined();
    expect((await as(me).read(active.id)).status).toBe(404);
    expect((await ingest(newKey, { batchId: "b", logs: makeLogs(1) })).status).toBe(401);
    expect((await projectsOf(me).remove(id, { name: "Real app" })).status).toBe(404);
    expect((await audits(me, id)).map(({ action }) => action)).toEqual(["project_key_created", "project_deleted"]);
  }, 60_000);

  it("removes more logs than one statement takes", async () => {
    const me = await owner();
    const app = await connected(me);
    await pool().query(
      `insert into public.log_events (workspace_id, project_id, service, level, message, occurred_at, received_at)
       select $1, $2, 'web', 'info', 'x', now(), now() from generate_series(1, 25000)`, [me.workspaceId, app.id]);
    expect((await projectsOf(me).remove(app.id, { name: app.name })).status).toBe(204);
    expect(await countIn("log_events", "project_id", app.id)).toBe(0);
  });

  it("does not fail or leave anything while batches arrive and runs work", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let round = 0; round < 3; round++) {
      const me = await owner();
      const runs = [await started(me), await started(me, "sign-in"), await started(me, "order-jobs")];
      const id = await turnReal(me);
      const { newKey } = await (await projectsOf(me).rotate(id)).json();
      const mine = await belongings(id);
      const work = runs.map((run) => advanceRun({ workspaceId: me.workspaceId, runId: run.id }));
      const batches = Array.from({ length: 10 }, (_, n) => ingest(newKey, { batchId: `b${n}`, logs: makeLogs(10) }));
      await new Promise((resolve) => setTimeout(resolve, round * 60));
      const removal = projectsOf(me).remove(id, { name: "Real app" });
      expect((await removal).status).toBe(204);
      for (const { status } of await Promise.all(batches)) expect([202, 401]).toContain(status);
      await Promise.all(work);
      expect(Object.values(await leftOf(mine)).reduce((sum, rows) => sum + rows, 0)).toBe(0);
    }
    expect(vi.mocked(console.error).mock.calls).toEqual([]);
    vi.restoreAllMocks();
  }, 60_000);
});

describe("deleting a project", () => {
  it("with thousands of incidents takes seconds", async () => {
    const me = await owner();
    const app = await connected(me);
    await pool().query(
      `insert into public.incidents (workspace_id, project_id, number, title, service, fingerprint, severity, status, error_threshold, window_minutes, opened_at)
       select $1, $2, 100000 + n, 'Repeated errors', 'service-' || n, 'test-' || n, 'high', 'open', 10, 5, now() from generate_series(1, 15000) n`,
      [me.workspaceId, app.id]);
    const start = performance.now();
    expect((await projectsOf(me).remove(app.id, { name: app.name })).status).toBe(204);
    // Before there was an index for it, about 11 seconds, which is more than one statement may take.
    expect(performance.now() - start).toBeLessThan(8_000);
    expect(await countIn("incidents", "project_id", app.id)).toBe(0);
  });

  it("waits for a page that begins to follow one of its runs, and both succeed", async () => {
    const me = await owner();
    const run = await started(me);
    const id = await turnReal(me);
    await pool().query("insert into public.run_streams (workspace_id, run_id, expires_at) values ($1, $2, now() - interval '1 minute')", [me.workspaceId, run.id]);
    const page = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await page.connect();
    try {
      // As takePlace() does it, stopped between its two writes.
      await page.query("begin");
      await page.query("select pg_advisory_xact_lock(hashtextextended('run_streams:' || $1, 0))", [me.workspaceId]);
      await page.query("delete from public.run_streams where workspace_id = $1", [me.workspaceId]);
      const removal = pool().query("select private.delete_project($1, $2) as gone", [me.workspaceId, id]);
      const { rows: [{ pid }] } = await page.query("select pg_backend_pid() as pid");
      await until(async () => (await pool().query("select 1 from pg_stat_activity where $1 = any (pg_blocking_pids(pid))", [pid])).rowCount === 1);
      await page.query("insert into public.run_streams (workspace_id, run_id, expires_at) values ($1, $2, now() + interval '1 minute')", [me.workspaceId, run.id]);
      await page.query("commit");
      expect((await removal).rows).toEqual([{ gone: true }]);
    } finally {
      await page.end();
    }
    expect(await countIn("run_streams", "workspace_id", me.workspaceId)).toBe(0);
  });
});

describe("deleting a project while its tickets are moved", () => {
  /** A real project with tickets in all columns, and tickets of the new demo shop between them. */
  async function board() {
    const me = await owner();
    const tickets = await seedTickets(pool(), me.workspaceId, Array.from({ length: 24 }, (_, n) => (["open", "in_progress", "done"] as const)[n % 3]!));
    const id = await turnReal(me);
    await failure(me);
    return { me, id, tickets };
  }

  it("waits for a move that has begun, and both succeed", async () => {
    const { me, id, tickets } = await board();
    const mover = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await mover.connect();
    try {
      // As updateTicket() does it, stopped between its locks and its writes.
      await mover.query("begin");
      await mover.query("select 1 from public.workspaces where id = $1 for key share", [me.workspaceId]);
      await mover.query("select pg_advisory_xact_lock(hashtextextended('ticket_number:' || $1::uuid, 0))", [me.workspaceId]);
      const removal = pool().query("select private.delete_project($1, $2) as gone", [me.workspaceId, id]);
      const { rows: [{ pid }] } = await mover.query("select pg_backend_pid() as pid");
      await until(async () => (await pool().query("select 1 from pg_stat_activity where $1 = any (pg_blocking_pids(pid))", [pid])).rowCount === 1);
      // It holds no ticket yet, so every one of them can still be moved, in any order.
      await mover.query("set local lock_timeout = '1s'");
      for (const ticket of tickets.toReversed()) await mover.query("update public.tickets set position = position + 1 where id = $1", [ticket.id]);
      await mover.query("commit");
      expect((await removal).rows).toEqual([{ gone: true }]);
    } finally {
      await mover.end();
    }
    expect(await countIn("tickets", "workspace_id", me.workspaceId)).toBe(0);
  });

  it("without any arranged order, nobody gets an error and no row is left", async () => {
    for (let round = 0; round < 6; round++) {
      const { me, id, tickets } = await board();
      const mine = await belongings(id);
      let removed = false;
      const codes: string[] = [];
      // Each moves its own ticket to the top or the end of another column, which renumbers the rest.
      const movers = tickets.slice(0, 4).map(async ({ id: ticketId }, index) => {
        for (let version = 1; ; version++) {
          try {
            await updateTicket(me as never, ticketId, { version, status: (["open", "in_progress", "done"] as const)[(index + version) % 3],
              beforeId: null });
          } catch (error) {
            codes.push((error as { code: string }).code);
            return;
          }
          if (removed) return;
        }
      });
      await new Promise((resolve) => setTimeout(resolve, 10 * round));
      await deleteProject(me, id, { name: "Real app" });
      removed = true;
      await Promise.all(movers);
      expect(codes.filter((code) => code !== "not_found")).toEqual([]);
      expect(Object.values(await leftOf(mine)).reduce((sum, rows) => sum + rows, 0)).toBe(0);
      expect(await countIn("tickets", "workspace_id", me.workspaceId)).toBe(0);
    }
  }, 60_000);
});

describe("incidents of a connected app", () => {
  it("name their project everywhere, can be listed by project, and cannot be investigated without consent", async () => {
    const me = await owner();
    const app = await connected(me, { name: "My shop" });
    await ingest(app.newKey, { batchId: "a", logs: makeLogs(10) });
    const demoIncident = await failure(me);
    const { GET } = await import("@/app/api/incidents/route");
    const { visitorOf } = await import("../runs/helpers");
    const list = (query = "") => visitorOf(me, async () => answer(await GET(new Request(`https://opspilot.test/api/incidents${query}`))));
    const { body: { items } } = await list();
    const demo = { id: await demoOf(me), name: "Demo shop", kind: "demo" };
    const real = { id: app.id, name: "My shop", kind: "real" };
    expect(items.map(({ project }: { project: object }) => project)).toEqual([demo, real]);
    expect((await list(`?project=${app.id}`)).body.items).toEqual([items[1]]);
    expect((await list(`?project=${demo.id}&status=open`)).body.items).toEqual([items[0]]);
    expect((await list(`?project=${randomUUID()}`)).body.items).toEqual([]);
    expect(await list("?project=nonsense")).toMatchObject({ status: 422, body: { errors: [{ field: "project" }] } });
    // Another owner who knows the ID sees nothing.
    const stranger = await owner();
    expect((await visitorOf(stranger, async () => (await GET(new Request(`https://opspilot.test/api/incidents?project=${app.id}`))).json())).items).toEqual([]);

    const { overview } = await import("@/server/incidents/overview");
    const { projects, attention, activity } = await overview(me);
    expect(projects).toBe(2);
    expect(attention.map(({ project }) => project)).toEqual([demo, real]);
    expect(activity.map(({ incident }) => incident.project)).toEqual([demo, real]);

    const refused = await answer(await as(me).start(items[1].id));
    expect(refused).toMatchObject({ status: 403, body: { code: "ai_not_allowed", detail: "AI use is off for this project. You can turn it on under Integrations." } });
    expect(await countIn("runs", "workspace_id", me.workspaceId)).toBe(0);
    const run = await (await as(me).start(demoIncident)).json();
    expect((await readRun(me, run.id)).status).toBe("queued");
  });
});
