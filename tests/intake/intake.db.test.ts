import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TOOLS } from "@/server/agent/tools";
import { pool } from "@/server/db/privileged";
import { MAX_PROJECT_BYTES } from "@/server/intake/intake";
import { hashKey } from "@/server/projects/key";
import type { ProjectWithKey } from "@/server/projects/projects";
import { HOST, removeCreatedGuests, type Guest } from "../access/helpers";
import { connected, contents, ingest, makeLogs, projectsOf, readProject } from "../projects/helpers";
import { owner, visitorOf } from "../runs/helpers";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());

let me: Guest;
let app: ProjectWithKey;

beforeAll(async () => {
  me = await owner();
});
beforeEach(async () => {
  app = await connected(me);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(removeCreatedGuests);

const batch = (count = 1, changes?: object, batchId: string = randomUUID()) => ({ batchId, logs: makeLogs(count, changes) });
const change = (changes: object = {}) => ({
  timestamp: new Date().toISOString(), service: "web", kind: "deploy", reference: "1.4.2", summary: "Lower the pool size", ...changes,
});
const stored = async (table = "log_events", id = app.id): Promise<number> =>
  (await pool().query(`select count(*)::int as n from public.${table} where project_id = $1`, [id])).rows[0].n;
const incidents = async () =>
  (await pool().query("select * from public.incidents where project_id = $1", [app.id])).rows;
const answer = async (reply: Response) => ({ status: reply.status, body: await reply.json() });
/** Forgets the requests so far, for tests that need more than 60. */
const nextMinute = () => pool().query("delete from public.intake_minutes where project_id = $1", [app.id]);

describe("a key", () => {
  it("lets its app send logs, which open an incident in that project, and the reply does not tell", async () => {
    const sent = await ingest(app.newKey, batch(10));
    expect(await answer(sent)).toEqual({ status: 202, body: { accepted: 10, duplicate: false } });
    expect(sent.headers.get("cache-control")).toContain("no-store");
    expect([...sent.headers.keys()].filter((name) => name.startsWith("access-control") || name === "set-cookie")).toEqual([]);
    expect(await incidents()).toMatchObject([{ project_id: app.id, service: "web", status: "open", workspace_id: me.workspaceId }]);
    expect(await readProject(me, app.id)).toMatchObject({
      lastLogAt: expect.any(String), today: { logs: 10, errors: 10, changes: 0 }, activeIncidents: 1, refused: null,
    });
  });

  it("gets the same 401 when it is missing, wrong, malformed, revoked or replaced, and nothing is stored", async () => {
    const old = app.newKey;
    const { newKey } = (await (await projectsOf(me).rotate(app.id)).json()) as ProjectWithKey;
    const revoked = await connected(me);
    expect((await projectsOf(me).revoke(revoked.id)).status).toBe(204);
    const before = await contents(me.workspaceId);

    const unknown = `op_live_${"A".repeat(43)}`;
    const attempts: [string, Response][] = [];
    for (const kind of ["logs", "changes"] as const) {
      const body = kind === "logs" ? batch(10) : { batchId: "x", changes: [change()] };
      for (const key of [old, revoked.newKey, unknown, "op_live_short", "", `${newKey}x`, newKey.slice(0, -1), hashKey(newKey), "' or 1=1 --"]) {
        attempts.push([`${kind} ${key.slice(0, 12)}`, await ingest(key, body, kind)]);
      }
      attempts.push([`${kind} no header`, await ingest(null, body, kind)]);
      attempts.push([`${kind} other scheme`, await ingest(null, body, kind, { authorization: `Basic ${newKey}` })]);
      attempts.push([`${kind} two keys`, await ingest(null, body, kind, { authorization: `Bearer ${unknown}, Bearer ${newKey}` })]);
      // The key comes first: a stranger learns nothing about what the body should be.
      attempts.push([`${kind} bad body`, await ingest(unknown, "{", kind, { "content-type": "text/plain" })]);
    }
    const replies = await Promise.all(attempts.map(async ([name, reply]) => [name, await answer(reply)] as const));
    for (const [name, reply] of replies) {
      expect(reply, name).toEqual({ status: 401, body: {
        type: "urn:opspilot:problem:invalid_key", title: "Invalid project key", status: 401, code: "invalid_key", detail: "The project key is not valid.",
      } });
    }
    expect(await contents(me.workspaceId)).toEqual(before);
    expect((await ingest(newKey, batch())).status).toBe(202);
  });

  it("does not store a batch that was on its way when the key was replaced", async () => {
    // The body arrives only after the key has been checked and replaced.
    let send = () => {};
    const body = new ReadableStream({
      start(controller) {
        send = () => {
          controller.enqueue(new TextEncoder().encode(JSON.stringify(batch())));
          controller.close();
        };
      },
    });
    const { POST } = await import("@/app/api/ingest/v1/logs/route");
    const slow = POST(new Request(`https://${HOST}/api/ingest/v1/logs`, {
      method: "POST", body, duplex: "half", headers: { "content-type": "application/json", authorization: `Bearer ${app.newKey}` },
    } as RequestInit));
    await vi.waitFor(async () => expect(await stored("intake_minutes")).toBe(1));
    await projectsOf(me).rotate(app.id);
    send();
    expect(await answer(await slow)).toMatchObject({ status: 401, body: { code: "invalid_key" } });
    expect([await stored(), await stored("intake_batches")]).toEqual([0, 0]);
  });

  it("is nowhere in the database, in what is printed, or in any later reply", async () => {
    const printed: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void printed.push(JSON.stringify(args)));
    }
    const { newKey: replacement } = (await (await projectsOf(me).rotate(app.id)).json()) as ProjectWithKey;
    const keys = [app.newKey, replacement];
    const replies = [
      await ingest(replacement, batch(1, { message: `Using key ${replacement}`, attributes: { note: replacement } })),
      await ingest(keys[0]!, batch()),
      await ingest(replacement, "{"),
      await ingest(replacement, { batchId: replacement, logs: [] }),
      await ingest(replacement, { batchId: "x", logs: [{ [replacement]: 1 }] }),
      await projectsOf(me).list(),
      await projectsOf(me).change(app.id, { windowMinutes: 6 }),
      await projectsOf(me).change(app.id, { windowMinutes: 0 }),
    ];
    // An error inside the server.
    const broken = vi.spyOn(pool(), "query").mockRejectedValueOnce(Object.assign(new Error(`failed for ${hashKey(replacement)}`), { code: "XX000" }) as never);
    replies.push(await ingest(replacement, batch()));
    broken.mockRestore();
    expect(replies.map(({ status }) => status)).toEqual([202, 401, 400, 422, 422, 200, 200, 422, 500]);
    const texts = await Promise.all(replies.map((reply) => reply.text()));
    // The name of an unknown field goes back to the sender, who has the key already.
    texts.splice(4, 1);
    for (const key of keys) {
      const secret = key.slice(12);
      expect(texts.join("\n")).not.toContain(secret);
      expect(texts.join("\n")).not.toContain(hashKey(key));
      expect(printed.join("\n")).not.toContain(secret);
      const { rows: tables } = await pool().query(
        `select format('%I.%I', schemaname, tablename) as name from pg_tables
         where schemaname in ('public', 'private', 'langgraph', 'auth', 'cron') order by 1`);
      expect(tables.length).toBeGreaterThan(20);
      for (const { name } of tables) {
        const { rowCount } = await pool().query(`select 1 from ${name} t where strpos(t::text, $1) > 0 limit 1`, [secret]);
        expect(rowCount, name).toBe(0);
      }
    }
    expect(printed).toHaveLength(1);
    const { rows: [row] } = await pool().query("select key_hash, key_prefix from public.projects where id = $1", [app.id]);
    expect(row).toEqual({ key_hash: hashKey(replacement), key_prefix: replacement.slice(0, 12) });
  });

  it("writes only to its own project, and opens nothing else", async () => {
    const other = await connected(me);
    for (const field of ["projectId", "project_id", "workspaceId", "received_at"]) {
      const reply = await answer(await ingest(app.newKey, { ...batch(), [field]: other.id }));
      expect(reply, field).toMatchObject({ status: 422, body: { errors: [{ field }] } });
      expect((await ingest(app.newKey, { batchId: "x", logs: makeLogs(1, { [field]: other.id }) })).status, field).toBe(422);
    }
    expect(await stored()).toBe(0);
    expect((await ingest(app.newKey, batch())).status).toBe(202);
    expect([await stored(), await stored("log_events", other.id)]).toEqual([1, 0]);

    // The key opens no other part of the API.
    const stranger = { browser: new (await import("../access/helpers")).Browser() };
    const headers = { host: HOST, origin: `https://${HOST}`, authorization: `Bearer ${app.newKey}` };
    const id = (await incidents())[0]?.id ?? randomUUID();
    const routes = [
      ["@/app/api/projects/route", "GET"], ["@/app/api/projects/route", "POST"], ["@/app/api/incidents/route", "GET"],
      ["@/app/api/incidents/[id]/route", "GET"], ["@/app/api/projects/[id]/route", "DELETE"], ["@/app/api/projects/[id]/key/route", "POST"],
    ] as const;
    const modules = {
      "@/app/api/projects/route": () => import("@/app/api/projects/route"), "@/app/api/incidents/route": () => import("@/app/api/incidents/route"),
      "@/app/api/incidents/[id]/route": () => import("@/app/api/incidents/[id]/route"), "@/app/api/projects/[id]/route": () => import("@/app/api/projects/[id]/route"),
      "@/app/api/projects/[id]/key/route": () => import("@/app/api/projects/[id]/key/route"),
    };
    for (const [path, method] of routes) {
      const handler = ((await modules[path]()) as unknown as Record<string, (request: Request, context: object) => Promise<Response>>)[method]!;
      const reply = await visitorOf(stranger, () => handler(
        new Request(`https://${HOST}/api`, { method, headers, ...(method !== "GET" && { body: "{}" }) }), { params: Promise.resolve({ id }) }));
      expect(reply.status, `${method} ${path}`).toBe(401);
    }
    for (const ingestRoute of [await import("@/app/api/ingest/v1/logs/route"), await import("@/app/api/ingest/v1/changes/route")]) {
      expect(Object.keys(ingestRoute)).toEqual(["POST"]);
    }
  });

  it("is all that counts: a signed-in browser without one gets 401", async () => {
    expect((await visitorOf(me, () => ingest(null, batch()))).status).toBe(401);
  });
});

describe("a batch", () => {
  it("sent twice at once is stored once, and again later is a duplicate, also across both operations", async () => {
    const same = batch(4);
    const replies = await Promise.all([ingest(app.newKey, same), ingest(app.newKey, same)]);
    expect(replies.map(({ status }) => status)).toEqual([202, 202]);
    const bodies = await Promise.all(replies.map((reply) => reply.json()));
    expect(bodies.sort((a, b) => b.accepted - a.accepted)).toEqual([{ accepted: 4, duplicate: false }, { accepted: 0, duplicate: true }]);
    expect(await answer(await ingest(app.newKey, { batchId: same.batchId, changes: [change()] }, "changes"))).toEqual({ status: 202, body: { accepted: 0, duplicate: true } });
    expect([await stored(), await stored("change_events")]).toEqual([4, 0]);
    expect((await readProject(me, app.id)).today.logs).toBe(4);
  });

  it("of 500 logs is stored, and one of 501 gets 413", async () => {
    expect(await answer(await ingest(app.newKey, batch(501)))).toMatchObject({ status: 413, body: { code: "too_large", detail: "Send at most 500 logs and 1 MB per request." } });
    expect(await stored()).toBe(0);
    expect((await ingest(app.newKey, batch(500))).status).toBe(202);
    expect(await stored()).toBe(500);
  });

  it.each([["logs", 1024 * 1024], ["changes", 256 * 1024]] as const)("of %s is measured in real bytes, whatever Content-Length says", async (kind, limit) => {
    // Three bytes for each character, so counting characters would let it pass.
    const valid = kind === "logs" ? batch() : { batchId: randomUUID(), changes: [change()] };
    const padded = (bytes: number) => {
      const text = JSON.stringify(valid);
      const space = bytes - Buffer.byteLength(text) - 9;
      return `${text.slice(0, -1)},"pad":"${"\u6F22".repeat(Math.floor(space / 3))}${"x".repeat(space % 3)}"}`;
    };
    expect(Buffer.byteLength(padded(limit))).toBe(limit);
    for (const headers of [{}, { "content-length": "10" }] as Record<string, string>[]) {
      expect((await answer(await ingest(app.newKey, padded(limit + 1), kind, headers))).body).toMatchObject({ status: 413, code: "too_large" });
    }
    // At the limit it is read, and refused only for the unknown field.
    expect(await answer(await ingest(app.newKey, padded(limit), kind))).toMatchObject({ status: 422, body: { errors: [{ field: "pad" }] } });
    expect((await ingest(app.newKey, JSON.stringify(valid) + " ".repeat(limit - Buffer.byteLength(JSON.stringify(valid))), kind)).status).toBe(202);
  });

  it("with one invalid log is refused as a whole, and the reply names the log", async () => {
    const logs = makeLogs(20);
    logs[7]!.level = "critical";
    const reply = await answer(await ingest(app.newKey, { batchId: "x", logs }));
    expect(reply).toMatchObject({ status: 422, body: { code: "validation", errors: [{ field: "logs.7.level" }] } });
    expect(reply.body.detail).toMatch(/^logs\.7\.level: /);
    expect([await stored(), await stored("intake_batches")]).toEqual([0, 0]);
    // The same ID can be used once the batch is right.
    expect(await (await ingest(app.newKey, { batchId: "x", logs: makeLogs(1) })).json()).toEqual({ accepted: 1, duplicate: false });
    const many = await answer(await ingest(app.newKey, { batchId: "y", logs: makeLogs(500, { level: "no" }) }));
    expect(many.body.errors).toHaveLength(20);
  });

  it.each([
    ["no logs", { batchId: "x" }, 422], ["an empty list", { batchId: "x", logs: [] }, 422], ["changes as well", { ...batch(), changes: [change()] }, 422],
    ["no batch ID", { logs: makeLogs(1) }, 422], ["a list", [], 422], ["null", "null", 422], ["broken JSON", "{", 400], ["nothing", "", 400],
  ])("with %s is refused", async (_, body, status) => {
    expect((await ingest(app.newKey, body)).status).toBe(status);
    expect(await stored("intake_batches")).toBe(0);
  });

  it.each([["text/plain", 400], ["application/json; charset=utf-8", 202], ["Application/JSON", 202], ["application/jsonp", 400], ["", 400]])(
    "with the content type %j gets %i", async (type, status) => {
      expect((await ingest(app.newKey, batch(), "logs", { "content-type": type })).status).toBe(status);
    });

  it("has its secrets masked before it is stored", async () => {
    await ingest(app.newKey, batch(1, { message: "login password=hunter2 { cookies: { sid: 'abc123' } }", attributes: { "DB password": "hunter2" } }));
    const { rows: [log] } = await pool().query("select message, attributes from public.log_events where project_id = $1", [app.id]);
    expect(log).toEqual({ message: "login password=[masked] { cookies: [masked] }", attributes: { "DB password": "[masked]" } });
  });

  it("has secrets masked in the name of its service too, which still fits", async () => {
    const secret = `password=x ${"a".repeat(89)}`;
    expect((await ingest(app.newKey, batch(1, { service: secret }))).status).toBe(202);
    expect((await ingest(app.newKey, { batchId: randomUUID(), changes: [change({ service: secret })] }, "changes")).status).toBe(202);
    for (const table of ["log_events", "change_events"]) {
      const { rows } = await pool().query(`select service from public.${table} where project_id = $1`, [app.id]);
      expect(rows).toEqual([{ service: `password=[masked] ${"a".repeat(82)}` }]);
    }
  });
});

describe("60 requests a minute", () => {
  it("are allowed and the 61st gets 429, whatever is in them and however they arrive", async () => {
    // Refused bodies count too. Several servers would count in the same row.
    const replies = await Promise.all(Array.from({ length: 70 }, (_, n) => ingest(app.newKey, n % 2 ? "{" : batch(1), n % 3 ? "logs" : "changes")));
    const refused = replies.filter(({ status }) => status === 429);
    expect(refused).toHaveLength(10);
    const wait = Number(refused[0]!.headers.get("retry-after"));
    expect(wait).toBeGreaterThan(50);
    expect(wait).toBeLessThanOrEqual(60);
    expect(await refused[0]!.json()).toMatchObject({ code: "rate_limited", detail: expect.stringMatching(/Try again in \d+ seconds\.$/) });
    expect(await readProject(me, app.id)).toMatchObject({ refused: { limit: "minute", at: expect.any(String) } });

    // Each key has its own count. A new key of the same project does not start again.
    expect((await ingest((await connected(me)).newKey, batch())).status).toBe(202);
    const { newKey } = await (await projectsOf(me).rotate(app.id)).json();
    expect((await ingest(newKey, batch())).status).toBe(429);

    // Those that were refused do not make the wait longer.
    await pool().query("update public.intake_minutes set started_at = clock_timestamp() - interval '20 seconds' where project_id = $1", [app.id]);
    const left = Number((await ingest(newKey, batch())).headers.get("retry-after"));
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(40);
    await pool().query("update public.intake_minutes set started_at = clock_timestamp() - interval '1 minute' where project_id = $1", [app.id]);
    expect((await ingest(newKey, batch())).status).toBe(202);
  });

  it("are counted without waiting for a batch that is being stored", async () => {
    await ingest(app.newKey, batch());
    const holder = await pool().connect();
    try {
      await holder.query("begin");
      await holder.query("select private.lock_project($1)", [app.id]);
      const start = performance.now();
      expect((await ingest(app.newKey, "{")).status).toBe(400);
      expect(performance.now() - start).toBeLessThan(1_000);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });
});

describe("the storage of one app", () => {
  it("takes a limited number of logs a day, says so, and still takes changes and repeats", async () => {
    vi.stubEnv("PROJECT_LOGS_PER_DAY", "10");
    const first = batch(8, { level: "info" });
    expect((await ingest(app.newKey, first)).status).toBe(202);
    const reply = await ingest(app.newKey, batch(3));
    expect(Number(reply.headers.get("retry-after"))).toBeLessThanOrEqual(24 * 3600);
    expect(await answer(reply)).toMatchObject({ status: 429, body: { code: "daily_limit_reached", detail: "This project takes at most 10 logs a day. The day ends at midnight UTC." } });
    expect([await stored(), await stored("intake_batches")]).toEqual([8, 1]);
    expect(await readProject(me, app.id)).toMatchObject({ today: { logs: 8 }, refused: { limit: "day" }, limits: { logsPerDay: 10 } });

    expect(await (await ingest(app.newKey, first)).json()).toEqual({ accepted: 0, duplicate: true });
    expect((await ingest(app.newKey, { batchId: "c", changes: [change()] }, "changes")).status).toBe(202);
    expect((await ingest(app.newKey, batch(2))).status).toBe(202);
    expect((await ingest(app.newKey, batch(1))).status).toBe(429);
    await pool().query("update public.intake_days set day = day - 1 where project_id = $1", [app.id]);
    expect((await ingest(app.newKey, batch(1))).status).toBe(202);
  });

  it("holds for batches that arrive together", async () => {
    vi.stubEnv("PROJECT_LOGS_PER_DAY", "10");
    const replies = await Promise.all(Array.from({ length: 8 }, () => ingest(app.newKey, batch(3))));
    expect(replies.filter(({ status }) => status === 202)).toHaveLength(3);
    expect(await stored()).toBe(9);
  });

  it("has a limit for everything it keeps, estimated close to the truth, and fewer days make room", async () => {
    await ingest(app.newKey, batch(500, { message: "Payment provider timeout after 5000ms for order 12345", attributes: { requestId: "req_123" } }));
    const { rows: [{ bytes }] } = await pool().query("select bytes::int from public.intake_days where project_id = $1", [app.id]);
    // Measured once on 150,000 logs like these, a fifth of them errors: 235 bytes for each, indexes included.
    expect(bytes / 500).toBeGreaterThan(235);
    expect(bytes / 500).toBeLessThan(400);

    await pool().query("insert into public.intake_days (workspace_id, project_id, day, bytes) select workspace_id, id, (now() at time zone 'utc')::date - 10, $2 from public.projects where id = $1",
      [app.id, MAX_PROJECT_BYTES - bytes - 100]);
    for (const [kind, body] of [["logs", batch()], ["changes", { batchId: "c", changes: [change()] }]] as const) {
      expect(await answer(await ingest(app.newKey, body, kind))).toMatchObject({ status: 429, body: { code: "storage_full" } });
    }
    expect(await readProject(me, app.id)).toMatchObject({ refused: { limit: "space" } });
    await projectsOf(me).change(app.id, { logRetentionDays: 7 });
    expect((await ingest(app.newKey, batch())).status).toBe(202);
  });
});

describe("a change record", () => {
  it("is on the page of the project's incident and in the agent's search, once, with its secrets masked", async () => {
    const changes = { batchId: "deploy-1.4.2", changes: [change({ url: "https://git.example/1", summary: "Set token=abc123 and the pool size" })] };
    expect(await answer(await ingest(app.newKey, changes, "changes"))).toEqual({ status: 202, body: { accepted: 1, duplicate: false } });
    expect(await (await ingest(app.newKey, changes, "changes")).json()).toEqual({ accepted: 0, duplicate: true });
    // Of another app in the same workspace.
    const other = await connected(me);
    await ingest(other.newKey, { batchId: "o", changes: [change({ summary: "Elsewhere" })] }, "changes");
    await nextMinute();
    await ingest(app.newKey, batch(10));
    const [incident] = await incidents();

    const { GET } = await import("@/app/api/incidents/[id]/route");
    const body = await (await visitorOf(me, () => GET(new Request(`https://${HOST}/api/incidents/x`), { params: Promise.resolve({ id: incident.id }) }))).json();
    expect(body.project).toEqual({ id: app.id, name: app.name, kind: "real" });
    expect(body.changes.items).toMatchObject([{ service: "web", kind: "deploy", reference: "1.4.2", summary: "Set token=[masked] and the pool size", url: "https://git.example/1" }]);
    const found = await TOOLS.list_changes.run(
      { workspaceId: me.workspaceId, projectId: app.id, incidentId: incident.id, openedAt: incident.opened_at }, {} as never);
    expect(found.items.map(({ snapshot }) => snapshot)).toEqual([expect.stringContaining("Set token=[masked] and the pool size")]);
  });

  it("with an unknown kind, another address than https or 51 at once is refused", async () => {
    const send = (changes: object[]) => ingest(app.newKey, { batchId: "x", changes }, "changes");
    expect(await answer(await send([change({ kind: "rollback" })]))).toMatchObject({ status: 422, body: { errors: [{ field: "changes.0.kind" }] } });
    expect((await send([change({ url: "http://git.example" })])).status).toBe(422);
    expect(await answer(await send(Array.from({ length: 51 }, () => change())))).toMatchObject({ status: 413, body: { detail: "Send at most 50 changes and 256 KB per request." } });
    expect((await ingest(app.newKey, { ...batch() }, "changes")).status).toBe(422);
    expect([await stored("change_events"), await stored("intake_batches")]).toEqual([0, 0]);
    expect((await send(Array.from({ length: 50 }, () => change()))).status).toBe(202);
    expect(await incidents()).toEqual([]);
  });
});
