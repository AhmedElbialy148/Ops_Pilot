import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { pool } from "@/server/db/privileged";
import { lockProject, storeBatch } from "@/server/intake/intake";
import { SCENARIOS } from "@/server/demo-shop/scenarios";
import { current, HOST, newGuest, removeCreatedGuests, type Guest } from "../access/helpers";

vi.mock("next/headers", async () => {
  const { current } = await import("../access/helpers");
  return { cookies: async () => current.browser };
});

const SERVICE = "checkout";
let guest: Guest;
let project: string;

beforeEach(async () => {
  guest = await newGuest();
  const { rows } = await pool().query("select id from public.projects where workspace_id = $1", [guest.workspaceId]);
  project = rows[0].id;
});
afterAll(removeCreatedGuests);

type Level = "debug" | "info" | "warn" | "error" | "fatal";
const makeLogs = (count: number, level: Level = "error", service = SERVICE, message = "Request failed") =>
  Array.from({ length: count }, () => ({ timestamp: new Date().toISOString(), level, service, message }));

const send = (logs: unknown[], batchId: string = randomUUID()) => storeBatch(pool(), project, { batchId, logs });

const incidents = async () =>
  (await pool().query("select * from public.incidents where workspace_id = $1 order by number", [guest.workspaceId])).rows;
const timeline = async (incidentId: string) =>
  (await pool().query("select seq, kind, details from public.incident_events where incident_id = $1 order by seq", [incidentId])).rows;
const count = async (table: string, workspaceId = guest.workspaceId) =>
  (await pool().query(`select count(*)::int as n from public.${table} where workspace_id = $1`, [workspaceId])).rows[0].n;

/** Moves everything that has arrived so far into the past. */
const age = (seconds: number) =>
  pool().query("update public.log_events set received_at = received_at - make_interval(secs => $2) where project_id = $1", [project, seconds]);

const end = (id: string, status: "resolved" | "closed") =>
  pool().query(`update public.incidents set status = $2, ${status}_at = clock_timestamp() where id = $1`, [id, status]);

describe("the error rule", () => {
  it("opens nothing at 9 errors and one incident at the 10th", async () => {
    await send(makeLogs(9));
    await send([...makeLogs(20, "warn"), ...makeLogs(9, "error", "search")]);
    expect(await incidents()).toEqual([]);

    const reply = await send(makeLogs(1));
    const [incident, ...others] = await incidents();
    expect(others).toEqual([]);
    expect(reply).toEqual({ duplicate: false, accepted: 1, opened: [incident.id] });
    expect(incident).toMatchObject({
      number: 1, service: SERVICE, severity: "high", status: "open", title: "Repeated errors in checkout",
      error_threshold: 10, window_minutes: 5, previous_incident_id: null, resolved_at: null, closed_at: null,
    });
    expect(await timeline(incident.id)).toEqual([{ seq: 1, kind: "opened", details: { errors: 10, fatal: 0 } }]);
  });

  it("opens nothing for 10 errors spread over 6 minutes, and counts those just inside 5", async () => {
    await send(makeLogs(5));
    await age(6 * 60);
    await send(makeLogs(5));
    expect(await incidents()).toEqual([]);

    await age(-(6 * 60) + 4 * 60 + 50); // The first five are now 4:50 old.
    await pool().query("update public.log_events set received_at = least(received_at, clock_timestamp()) where project_id = $1", [project]);
    await send(makeLogs(1));
    expect(await incidents()).toHaveLength(1);
  });

  it("goes by arrival, whatever time the app claims, and refuses an arrival time from outside", async () => {
    await send(makeLogs(10).map((log) => ({ ...log, timestamp: "2020-01-01T00:00:00Z" })));
    expect(await incidents()).toHaveLength(1);
    const before = await count("log_events");
    for (const field of ["received_at", "receivedAt"]) {
      await expect(send(makeLogs(1).map((log) => ({ ...log, [field]: "2020-01-01T00:00:00Z" })))).rejects.toMatchObject({ code: "validation" });
    }
    expect(await count("log_events")).toBe(before);
  });

  it("counts fatal logs, and calls the incident critical", async () => {
    await send(makeLogs(10, "fatal"));
    expect(await incidents()).toMatchObject([{ severity: "critical" }]);
  });

  it("opens one incident for ten different messages", async () => {
    await send(makeLogs(10).map((log, n) => ({ ...log, message: `Failure of kind ${n}` })));
    expect(await incidents()).toHaveLength(1);
  });

  it("opens one incident per failing service, numbered within the workspace", async () => {
    const { opened } = await send([...makeLogs(10), ...makeLogs(10, "error", "search")]);
    expect(opened).toHaveLength(2);
    expect((await incidents()).map((i) => [i.number, i.service])).toEqual([[1, "checkout"], [2, "search"]]);
  });

  it("adds later errors to the active incident, one entry per batch", async () => {
    await send(makeLogs(10));
    const [incident] = await incidents();
    await pool().query("update public.incidents set status = 'investigating' where id = $1", [incident.id]);
    await age(60);
    expect(await send(makeLogs(40))).toMatchObject({ opened: [] });
    await send(makeLogs(3, "info"));
    expect(await incidents()).toMatchObject([{ id: incident.id, status: "investigating" }]);
    expect(await timeline(incident.id)).toEqual([
      { seq: 1, kind: "opened", details: { errors: 10, fatal: 0 } },
      { seq: 2, kind: "errors_added", details: { errors: 40, fatal: 0 } },
    ]);
  });
});

describe("after an incident has ended", () => {
  it.each(["closed", "resolved"] as const)("(%s) one stray error opens nothing, and a new failure opens a linked incident", async (status) => {
    await send(makeLogs(10));
    const [first] = await incidents();
    await end(first.id, status);

    await send(makeLogs(1));
    await send(makeLogs(8));
    expect(await incidents()).toHaveLength(1);

    await send(makeLogs(1));
    expect(await incidents()).toMatchObject([
      { id: first.id, status, previous_incident_id: null },
      { number: 2, status: "open", previous_incident_id: first.id },
    ]);
  });

  it("counts from when it was resolved, even if it is closed later", async () => {
    await send(makeLogs(10));
    const [first] = await incidents();
    await end(first.id, "resolved");
    await send(makeLogs(9));
    await end(first.id, "closed");
    await send(makeLogs(1));
    expect(await incidents()).toHaveLength(2);
  });
});

/** Runs `work` with two connections of its own. */
async function withTwo(work: (a: pg.Client, b: pg.Client) => Promise<void>) {
  const clients = [0, 1].map(() => new pg.Client({ connectionString: process.env.DATABASE_URL }));
  await Promise.all(clients.map((client) => client.connect()));
  try {
    await work(clients[0]!, clients[1]!);
  } finally {
    await Promise.all(clients.map((client) => client.end()));
  }
}

const isWaiting = async (client: pg.Client & { processID?: number }) =>
  (await pool().query("select cardinality(pg_blocking_pids($1)) > 0 as waiting", [client.processID])).rows[0].waiting;

/** Waits until `work` on this connection is held up by a lock, or has finished without waiting. */
async function heldUp(client: pg.Client, work: Promise<unknown>) {
  let finished = false;
  work.then(() => (finished = true), () => (finished = true));
  await vi.waitFor(async () => expect(finished || (await isWaiting(client))).toBe(true), { timeout: 5_000 });
}

describe("batches sent at the same moment", () => {
  // The first transaction has stored its batch but not committed when the second one starts, so they always overlap.
  it.each([2, 5])("with 6 errors stored, two overlapping batches of %i open one incident", async (size) => {
    await send(makeLogs(6));
    await withTwo(async (a, b) => {
      await a.query("begin");
      await storeBatch(a as never, project, { batchId: "a", logs: makeLogs(size) });
      const second = storeBatch(b as never, project, { batchId: "b", logs: makeLogs(size) });
      await heldUp(b, second);
      await a.query("commit");
      await second;
    });
    const found = await incidents();
    expect(found).toHaveLength(1);
    expect(await count("log_events")).toBe(6 + 2 * size);
    expect(await timeline(found[0].id)).toHaveLength(size === 2 ? 1 : 2);
  });

  it("without any arranged order, five at once open one incident", async () => {
    await Promise.all(Array.from({ length: 5 }, () => send(makeLogs(3))));
    expect(await incidents()).toHaveLength(1);
    expect(await count("log_events")).toBe(15);
  });

  it("the same batch sent twice at once is stored once", async () => {
    const replies = await Promise.all([send(makeLogs(4), "same"), send(makeLogs(4), "same")]);
    expect(replies.map((r) => [r.duplicate, r.accepted]).sort()).toEqual([[false, 4], [true, 0]]);
    expect(await count("log_events")).toBe(4);
    expect(await send(makeLogs(10), "same")).toEqual({ duplicate: true, accepted: 0, opened: [] });
    expect(await incidents()).toEqual([]);
  });
});

describe("a batch that overlaps another change", () => {
  it("joins an incident that is being reopened", async () => {
    await send(makeLogs(10));
    const [incident] = await incidents();
    await end(incident.id, "resolved");
    await withTwo(async (a, b) => {
      await a.query("begin");
      await lockProject(a as never, project);
      await a.query("update public.incidents set status = 'open', resolved_at = null where id = $1", [incident.id]);
      const batch = storeBatch(b as never, project, { batchId: "b", logs: makeLogs(10) });
      await heldUp(b, batch);
      await a.query("commit");
      expect(await batch).toMatchObject({ accepted: 10, opened: [] });
    });
    expect(await incidents()).toMatchObject([{ id: incident.id, status: "open" }]);
    expect(await timeline(incident.id)).toHaveLength(2);
  });

  const removeWorkspace = (client: pg.Client) =>
    client.query("delete from public.workspaces where id = $1", [guest.workspaceId]);

  async function expectNothingLeft() {
    for (const table of ["projects", "intake_batches", "log_events", "change_events", "incidents", "incident_events"]) {
      expect(await count(table), table).toBe(0);
    }
  }

  it("finishes before a deletion that started later, which then removes everything", async () => {
    await withTwo(async (a, b) => {
      await a.query("begin");
      await storeBatch(a as never, project, { batchId: "a", logs: makeLogs(6) });
      const deletion = removeWorkspace(b);
      await heldUp(b, deletion);
      // Opens the incident, which needs its number, while the deletion waits.
      expect((await storeBatch(a as never, project, { batchId: "b", logs: makeLogs(6) })).opened).toHaveLength(1);
      await a.query("commit");
      await deletion;
    });
    await expectNothingLeft();
  });

  it("is refused after a deletion that started earlier", async () => {
    await withTwo(async (a, b) => {
      await a.query("begin");
      await removeWorkspace(a);
      const batch = storeBatch(b as never, project, { batchId: "b", logs: makeLogs(10) });
      await heldUp(b, batch);
      await a.query("commit");
      await expect(batch).rejects.toMatchObject({ code: "not_found" });
    });
    await expectNothingLeft();
  });

  it.each(["storeBatch", "breakShop"])("waits for the workspace before it locks the project (%s)", async (caller) => {
    await withTwo(async (a) => {
      await a.query("begin");
      await a.query("select 1 from public.workspaces where id = $1 for update", [guest.workspaceId]);
      const work = caller === "storeBatch" ? send(makeLogs(1)) : breakShop("sign-in");
      await vi.waitFor(async () => {
        const { rows } = await a.query("select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))");
        expect(rows).toHaveLength(1);
      }, { timeout: 5_000 });
      await a.query("select 1 from public.projects where id = $1 for update nowait", [project]);
      await a.query("commit");
      await work;
    });
    expect(await count("intake_batches")).toBe(1);
  });

  it("from another project of the workspace gets its own incident number", async () => {
    const { rows } = await pool().query(
      "insert into public.projects (workspace_id, name, kind) values ($1, 'Second', 'demo') returning id",
      [guest.workspaceId],
    );
    await withTwo(async (a, b) => {
      await a.query("begin");
      await storeBatch(a as never, project, { batchId: "a", logs: makeLogs(10) });
      const second = storeBatch(b as never, rows[0].id, { batchId: "b", logs: makeLogs(10) });
      await heldUp(b, second);
      await a.query("commit");
      await second;
    });
    expect((await incidents()).map((i) => i.number)).toEqual([1, 2]);
  });
});

const nested = (levels: number) => JSON.parse("[".repeat(levels) + "]".repeat(levels)) as unknown;

describe("what is stored", () => {
  it("has secrets masked in messages, attributes and changes", async () => {
    const secret = "EXAMPLEexample0123456789";
    const key = ["sk", "live", secret].join("_");
    await storeBatch(pool(), project, {
      batchId: "secrets",
      logs: [
        { ...makeLogs(1)[0], message: `Call failed with key ${key}` },
        { ...makeLogs(1)[0], message: `Call failed with Bearer ${secret}` },
        { ...makeLogs(1)[0], message: `Login failed: password=${secret}` },
        { ...makeLogs(1)[0], attributes: { request: { password: secret, url: `postgres://shop:${secret}@db/shop` } } },
      ],
      changes: [{ timestamp: new Date().toISOString(), service: SERVICE, kind: "config", reference: "1", summary: `Set API_KEY=${secret}` }],
    });
    const { rows } = await pool().query("select message, attributes from public.log_events where project_id = $1 order by id", [project]);
    expect(rows).toEqual([
      { message: "Call failed with key [masked]", attributes: {} },
      { message: "Call failed with Bearer [masked]", attributes: {} },
      { message: "Login failed: password=[masked]", attributes: {} },
      { message: "Request failed", attributes: { request: { password: "[masked]", url: "postgres://shop:[masked]@db/shop" } } },
    ]);
    const changes = await pool().query("select summary from public.change_events where project_id = $1", [project]);
    expect(changes.rows).toEqual([{ summary: "Set API_KEY=[masked]" }]);
  });

  it.each([
    ["an unknown level", [{ level: "panic" }], "validation"],
    ["a message over 8,000 characters", [{ message: "x".repeat(8_001) }], "validation"],
    ["attributes nested 21 levels deep", [{ attributes: { a: nested(20) } }], "validation"],
    ["attributes nested deeper than the stack", [{ attributes: { a: nested(200_000) } }], "validation"],
    ["attributes over 4 KB", [{ attributes: { a: "x".repeat(4_096) } }], "validation"],
    ["a time that is not a time", [{ timestamp: "yesterday" }], "validation"],
    ["a year Postgres cannot store", [{ timestamp: "0000-01-01T00:00:00Z" }], "validation"],
    ["a year far in the future", [{ timestamp: "9999-12-31T23:59:59Z" }], "validation"],
    ["a year that is out of range only in UTC", [{ timestamp: "2099-12-31T23:59:59-10:00" }], "validation"],
    ["501 logs", Array.from({ length: 501 }, () => ({})), "too_large"],
  ])("is nothing when the batch has %s", async (_, changesToLogs, code) => {
    const logs = [...(code === "too_large" ? [] : makeLogs(1)), ...changesToLogs.map((change) => ({ ...makeLogs(1)[0], ...change }))];
    await expect(send(logs)).rejects.toMatchObject({ code });
    expect(await count("log_events")).toBe(0);
    expect(await count("intake_batches")).toBe(0);
  });

  it.each([
    ["an offset Postgres refuses", "2026-12-27T09:13:58+16:00", "2026-12-26T17:13:58.000Z"],
    ["a very long fraction", `2026-12-27T09:13:58.${"1".repeat(130)}Z`, "2026-12-27T09:13:58.111Z"],
  ])("keeps the right time for %s", async (_, timestamp, expected) => {
    await storeBatch(pool(), project, {
      batchId: "times",
      logs: [{ ...makeLogs(1)[0], timestamp }],
      changes: [{ timestamp, service: SERVICE, kind: "other", reference: "1", summary: "x" }],
    });
    for (const table of ["log_events", "change_events"]) {
      const { rows } = await pool().query(`select occurred_at from public.${table} where project_id = $1`, [project]);
      expect(rows.map((row) => row.occurred_at.toISOString()), table).toEqual([expected]);
    }
  });

  it("accepts characters and numbers that Postgres is strict about, in every field", async () => {
    const odd = "a\0\ud800\udc00\udfff\ud800";
    await storeBatch(pool(), project, {
      batchId: odd,
      logs: [
        { ...makeLogs(1)[0], service: odd, message: odd, attributes: { [odd]: [odd, { [odd]: odd }] } },
        { ...makeLogs(1)[0], attributes: { big: 1.7e308, small: 5e-324 } },
      ],
      changes: [{ timestamp: new Date().toISOString(), service: odd, kind: "other", reference: odd, summary: odd, url: `https://a.example/${odd}` }],
    });
    expect(await count("log_events")).toBe(2);
    expect(await count("change_events")).toBe(1);
  });

  it("accepts text that Postgres cannot hold as it is", async () => {
    await send([{ ...makeLogs(1)[0], message: "a\0b\ud800c", attributes: { "k\0": "v\0" } }]);
    const { rows } = await pool().query("select message, attributes from public.log_events where project_id = $1", [project]);
    expect(rows).toEqual([{ message: "a\ufffdb\ufffdc", attributes: { "k\ufffd": "v\ufffd" } }]);
  });

  it("goes away with the workspace, linked incidents included", async () => {
    await breakShop("payment-service");
    const [first] = await incidents();
    await end(first.id, "closed");
    await breakShop("payment-service");
    expect(await incidents()).toHaveLength(2);
    await pool().query("delete from public.workspaces where id = $1", [guest.workspaceId]);
    for (const table of ["intake_batches", "log_events", "change_events", "incidents", "incident_events"]) {
      expect(await count(table), table).toBe(0);
    }
  });
});

async function breakShop(key: string, headers: Record<string, string> = { origin: `https://${HOST}` }) {
  const { POST } = await import("@/app/api/demo-shop/scenarios/[key]/route");
  const request = new Request(`https://${HOST}/api/demo-shop/scenarios/${key}`, { method: "POST", headers: { host: HOST, ...headers } });
  return POST(request, { params: Promise.resolve({ key }) });
}

describe("POST /api/demo-shop/scenarios/{key}", () => {
  it.each(SCENARIOS.map(({ key, service }) => [key, service]))("%s opens one incident for %s", async (key, service) => {
    const reply = await breakShop(key);
    expect(reply.status).toBe(202);
    const body = await reply.json();
    const [incident, ...others] = await incidents();
    expect(others).toEqual([]);
    expect(Object.keys(body).sort()).toEqual(["activity", "incident", "opened"]);
    expect(body).toMatchObject({
      opened: true,
      incident: { id: incident.id, number: 1, service, severity: incident.severity, rule: "10 or more errors in 5 minutes" },
    });
    expect(body.activity.length).toBeGreaterThanOrEqual(10);
    const changes = await count("change_events");
    expect(changes).toBeGreaterThan(1);

    // Again while it is failing: more errors, but nothing new was changed.
    expect(await (await breakShop(key)).json()).toMatchObject({ opened: false, incident: { id: incident.id } });
    expect(await count("change_events")).toBe(changes);
    expect(await timeline(incident.id)).toHaveLength(2);
  });

  it("answers 404 for an unknown failure and stores nothing", async () => {
    for (const key of ["payment", "constructor", "PAYMENT-SERVICE", "../sign-in"]) {
      const reply = await breakShop(key);
      expect(reply.status, key).toBe(404);
      expect(await reply.json()).toMatchObject({ code: "not_found" });
    }
    expect(await count("log_events")).toBe(0);
    expect(await count("intake_batches")).toBe(0);
  });

  it("refuses a stranger, another site and an expired guest, and stores nothing", async () => {
    expect((await breakShop("sign-in", {})).status).toBe(403);
    expect((await breakShop("sign-in", { origin: "https://evil.example" })).status).toBe(403);
    await pool().query("update public.workspaces set expires_at = now() - interval '1 second' where id = $1", [guest.workspaceId]);
    expect((await breakShop("sign-in")).status).toBe(401);
    current.browser.cookies.clear();
    expect((await breakShop("sign-in")).status).toBe(401);
    expect(await count("log_events")).toBe(0);
  });

  it("changes only the workspace of the person who asked", async () => {
    const other = await newGuest();
    await breakShop("sign-in");
    expect(await count("incidents", other.workspaceId)).toBe(1);
    expect(await count("log_events")).toBe(0);
    expect(await count("incidents")).toBe(0);
  });

  it("refuses the 11th failure in 5 minutes, even when they are sent together", async () => {
    const replies = await Promise.all(Array.from({ length: 12 }, () => breakShop("sign-in")));
    expect(replies.map((r) => r.status).sort()).toEqual([...Array(10).fill(202), 429, 429]);
    const refused = replies.find((r) => r.status === 429)!;
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(280);
    expect(await count("intake_batches")).toBe(10);
    await pool().query("update public.intake_batches set received_at = received_at - interval '5 minutes' where project_id = $1", [project]);
    expect((await breakShop("sign-in")).status).toBe(202);
  });

  it("refuses a guest's 101st failure for good, but not the owner's", async () => {
    await pool().query(
      `insert into public.intake_batches (workspace_id, project_id, batch_id, received_at)
       select $1, $2, 'old-' || n, now() - interval '6 minutes' from generate_series(1, 99) n`,
      [guest.workspaceId, project],
    );
    const replies = await Promise.all([breakShop("sign-in"), breakShop("sign-in")]);
    expect(replies.map((r) => r.status).sort()).toEqual([202, 429]);
    const refused = replies.find((r) => r.status === 429)!;
    expect((await refused.json()).detail).toBe(
      "This demo has used all 100 of its failures. Leave the demo and start a new one to continue.",
    );
    expect(refused.headers.has("retry-after")).toBe(false);
    expect(await count("intake_batches")).toBe(100);

    await pool().query("update public.workspaces set kind = 'owner', expires_at = null where id = $1", [guest.workspaceId]);
    expect((await breakShop("sign-in")).status).toBe(202);
  });
});
