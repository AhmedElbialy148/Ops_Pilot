import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { TOOLS } from "@/server/agent/tools";
import { pool } from "@/server/db/privileged";
import { storeBatch } from "@/server/intake/intake";
import type { Queue } from "@/server/incidents/queue";
import { current, HOST, newGuest, removeCreatedGuests, type Guest } from "../access/helpers";
import { seedIncidents, SERVICES } from "./seed";

vi.mock("next/headers", async () => {
  const { current } = await import("../access/helpers");
  return { cookies: async () => current.browser };
});

let guest: Guest;
let project: string;

beforeEach(async () => {
  guest = await newGuest();
  const { rows } = await pool().query("select id from public.projects where workspace_id = $1", [guest.workspaceId]);
  project = rows[0].id;
});
afterAll(removeCreatedGuests);

async function list(query: Record<string, string> | string = {}) {
  const { GET } = await import("@/app/api/incidents/route");
  return GET(new Request(`https://${HOST}/api/incidents?${new URLSearchParams(query)}`));
}
const read = async (query?: Record<string, string>) => {
  const reply = await list(query);
  expect(reply.status).toBe(200);
  return (await reply.json()) as Queue;
};

const context = (id: string) => ({ params: Promise.resolve({ id }) });

async function get(id: string) {
  const { GET } = await import("@/app/api/incidents/[id]/route");
  return GET(new Request(`https://${HOST}/api/incidents/${id}`), context(id));
}

async function patch(id: string, body: unknown, headers: Record<string, string> = { origin: `https://${HOST}` }) {
  const { PATCH } = await import("@/app/api/incidents/[id]/route");
  const request = new Request(`https://${HOST}/api/incidents/${id}`, {
    method: "PATCH", headers: { host: HOST, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return PATCH(request, context(id));
}
const move = (id: string, expectedStatus: string, status: string) => patch(id, { status, expectedStatus });

const makeErrors = (count: number) =>
  Array.from({ length: count }, () => ({
    timestamp: new Date().toISOString(), level: "error" as const, service: "checkout", message: "Request failed",
  }));
const send = (count: number) => storeBatch(pool(), project, { batchId: randomUUID(), logs: makeErrors(count) });
const openIncident = async () => (await send(10)).opened[0]!;

const incidents = async () =>
  (await pool().query("select * from public.incidents where workspace_id = $1 order by number", [guest.workspaceId])).rows;
const events = async (id: string) =>
  (await pool().query("select * from public.incident_events where incident_id = $1 order by seq", [id])).rows;
const stored = async (id: string) => ({
  incident: (await incidents()).find((incident) => incident.id === id), events: await events(id),
});

describe("GET /api/incidents", () => {
  it("returns exactly the matching incidents for each filter and every combination", async () => {
    const all = await seedIncidents(pool(), guest.workspaceId, 72);
    const options = {
      service: [undefined, ...SERVICES, "unknown"],
      severity: [undefined, "critical", "high"],
      status: [undefined, "open", "investigating", "resolved", "closed"],
    };
    let matched = 0;
    for (const service of options.service) for (const severity of options.severity) for (const status of options.status) {
      const filters = Object.fromEntries(Object.entries({ service, severity, status }).filter(([, value]) => value)) as Record<string, string>;
      const expected = all.filter((incident) => Object.entries(filters).every(([key, value]) => incident[key as "service"] === value));
      const { items, nextCursor } = await read({ ...filters, limit: "100" });
      expect(items.map((item) => item.id), JSON.stringify(filters)).toEqual(expected.map((incident) => incident.id));
      expect(nextCursor).toBeNull();
      if (service && severity && status) matched += items.length;
    }
    // Every seeded incident was found by exactly one full combination, so none of them was empty by mistake.
    expect(matched).toBe(72);
  });

  it("returns each of 120 incidents once, in order, while new ones arrive between pages", async () => {
    const originals = (await seedIncidents(pool(), guest.workspaceId, 120)).map((incident) => incident.id);
    for (const limit of [undefined, "7"]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page = await read({ ...(limit && { limit }), ...(cursor && { cursor }) });
        expect(page.items.length).toBeLessThanOrEqual(Number(limit ?? 50));
        seen.push(...page.items.map((item) => item.id));
        cursor = page.nextCursor;
        pages++;
        await seedIncidents(pool(), guest.workspaceId, 4, new Date().toISOString());
      } while (cursor);
      expect(pages).toBeGreaterThan(2);
      expect(seen.filter((id) => originals.includes(id))).toEqual(originals);
      expect(new Set(seen).size).toBe(seen.length);
    }
  });

  it("keeps the filter while paging, and has no next page when the last one is exactly full", async () => {
    const open = (await seedIncidents(pool(), guest.workspaceId, 24)).filter((incident) => incident.status === "open");
    const half = String(open.length / 2);
    const first = await read({ status: "open", limit: half });
    const second = await read({ status: "open", limit: half, cursor: first.nextCursor! });
    expect([...first.items, ...second.items].map((item) => item.id)).toEqual(open.map((incident) => incident.id));
    expect(second.nextCursor).toBeNull();
  });

  it("lists only the documented fields, and nothing for an empty workspace", async () => {
    expect(await read()).toEqual({ items: [], nextCursor: null });
    const id = await openIncident();
    expect((await read()).items).toEqual([{
      id, number: 1, title: "Repeated errors in checkout", service: "checkout", severity: "high", status: "open",
      openedAt: expect.stringMatching(/Z$/), project: { id: project, name: "Demo shop", kind: "demo" },
    }]);
  });

  const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  it.each([
    ["severity", "severity=low"],
    ["status", "status=OPEN"],
    ["status", "status="],
    ["status", "status=open&status=closed"],
    ["service", "service="],
    ["service", "service=a%00b"],
    ["service", `service=${"x".repeat(101)}`],
    ["limit", "limit=0"],
    ["limit", "limit=101"],
    ["limit", "limit=1.5"],
    ["cursor", "cursor=nonsense"],
    ["cursor", `cursor=${cursor(["2026-02-30T00:00:00.000000Z", randomUUID()])}`],
    ["cursor", `cursor=${cursor(["2026-02-20T00:00:00.000000Z", "1 or 1=1"])}`],
    ["cursor", `cursor=${cursor(["infinity", randomUUID()])}`],
    ["project", "project=mine"],
    ["project", "project="],
    ["workspaceId", `workspaceId=${randomUUID()}`],
  ])("answers 422 naming %s for %s", async (field, query) => {
    const reply = await list(query);
    expect(reply.status).toBe(422);
    expect(await reply.json()).toMatchObject({ code: "validation", errors: [{ field }] });
  });
});

describe("GET /api/incidents/{id}", () => {
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const log = (minutes: number, message: string, service = "checkout") =>
    ({ timestamp: at(minutes), level: "info" as const, service, message });
  const change = (minutes: number, service: string, summary: string) =>
    ({ timestamp: at(minutes), service, kind: "deploy" as const, reference: "1", summary });

  it("has the logs of its service and the changes of every service from around that time", async () => {
    await storeBatch(pool(), project, {
      batchId: "context",
      logs: [log(-31, "too old"), log(-29, "early"), log(29, "late"), log(31, "too late"), log(-1, "other", "search")],
      changes: [change(-25 * 60, "checkout", "too old"), change(-23 * 60, "search", "elsewhere"), change(-1, "checkout", "here"), change(31, "checkout", "too late")],
    });
    // These also arrived at another time. Otherwise the app's clock would be taken for wrong.
    for (const table of ["log_events", "change_events"]) {
      await pool().query(
        `update public.${table} set received_at = occurred_at where project_id = $1 and coalesce(to_jsonb(${table}) ->> 'message', to_jsonb(${table}) ->> 'summary') like 'too %'`,
        [project]);
    }
    const id = await openIncident();
    const body = await (await get(id)).json();
    expect(body).toMatchObject({
      id, number: 1, status: "open", moves: ["investigating", "resolved", "closed"], rule: "10 or more errors in 5 minutes",
      resolvedAt: null, closedAt: null, previous: null,
      timeline: { total: 1, items: [{ seq: 1, kind: "opened", by: "OpsPilot", details: { errors: 10, fatal: 0 } }] },
      logs: { truncated: false }, changes: { truncated: false },
    });
    expect(body.logs.items.map((line: { message: string }) => line.message)).toEqual(["early", ...Array(10).fill("Request failed"), "late"]);
    expect(body.changes.items.map((line: { summary: string }) => line.summary)).toEqual(["here", "elsewhere"]);
    expect(body.project).toEqual({ id: project, name: "Demo shop", kind: "demo" });
    expect(JSON.stringify(body)).not.toMatch(/workspace|fingerprint|actor/i);
    for (const secret of [guest.workspaceId, guest.userId]) expect(JSON.stringify(body)).not.toContain(secret);
  });

  it.each([["3 hours behind", -180], ["3 hours ahead", 180]])("has the logs and changes of an app whose clock is %s, and so do the agent's searches", async (_, offset) => {
    // Enough noise with a right clock to fill the agent's list, if the others were ranked by their own time.
    await storeBatch(pool(), project, { batchId: "noise", logs: Array.from({ length: 60 }, (_, n) => log(-20 - n / 10, `noise ${n}`, "search")) });
    const { opened: [id] } = await storeBatch(pool(), project, {
      batchId: "wrong", logs: Array.from({ length: 10 }, (_, n) => ({ ...log(offset, `failed ${n}`), level: "error" as const })),
      changes: [change(offset - (offset < 0 ? 24 * 60 : 0), "checkout", "the cause")],
    });
    const { logs, changes, openedAt } = await (await get(id!)).json();
    expect(logs.items.map((line: { message: string }) => line.message)).toEqual(Array.from({ length: 10 }, (_, n) => `failed ${n}`));
    expect(Math.round((Date.parse(logs.items[0].at) - Date.parse(openedAt)) / 60_000)).toBe(offset);
    expect(changes.items.map((line: { summary: string }) => line.summary)).toEqual(["the cause"]);

    const scope = { workspaceId: guest.workspaceId, projectId: project, incidentId: id!, openedAt: new Date(openedAt) };
    const found = await TOOLS.search_logs.run(scope, {} as never);
    expect(found.items.filter(({ locator }) => locator === "checkout / error").map(({ at }) => at))
      .toEqual(logs.items.map((line: { at: string }) => line.at));
    expect(found.items).toHaveLength(40);
    expect((await TOOLS.search_logs.run(scope, { minutes_before: 1, minimum_level: "error" } as never)).items).toHaveLength(10);
    expect((await TOOLS.list_changes.run(scope, {} as never)).items.map(({ snapshot }) => snapshot)).toEqual(["the cause"]);
  });

  it("lets the agent look back a few minutes only, also within one batch", async () => {
    const { opened: [id] } = await storeBatch(pool(), project, {
      batchId: "one", logs: [log(-20, "older"), log(-1, "recent"), ...makeErrors(10)],
    });
    const { rows: [incident] } = await pool().query("select opened_at from public.incidents where id = $1", [id]);
    const search = async (args: object) => (await TOOLS.search_logs.run(
      { workspaceId: guest.workspaceId, projectId: project, incidentId: id!, openedAt: incident.opened_at }, { minimum_level: "info", ...args } as never)).items
      .map(({ snapshot }) => snapshot).filter((text) => text !== "Request failed");
    expect(await search({ minutes_before: 5 })).toEqual(["recent"]);
    expect(await search({})).toEqual(["older", "recent"]);
  });

  it("keeps the logs closest to the opening and says that the list is cut", async () => {
    const batch = (name: string, minutes: number, count: number, step: number) =>
      storeBatch(pool(), project, {
        batchId: name, logs: Array.from({ length: count }, (_, n) => log(minutes + n * step, `${name} ${n}`)),
      });
    await batch("before", -20, 105, 0.1);
    await batch("after", 5, 100, 0.1);
    const id = await openIncident();
    const { logs } = await (await get(id)).json();
    expect(logs.truncated).toBe(true);
    expect(logs.items).toHaveLength(200);
    expect(logs.items[0].message).toBe("before 15");
    expect(logs.items.at(-1).message).toBe("after 99");

    await batch("later", 16, 1, 0.1);
    const again = (await (await get(id)).json()).logs;
    expect(again.items.at(-1).message).toBe("after 99");
  });

  it("shortens a very long message and says so", async () => {
    await storeBatch(pool(), project, { batchId: "long", logs: [log(-1, "x".repeat(8_000))] });
    const { logs } = await (await get(await openIncident())).json();
    expect(logs.items[0]).toMatchObject({ message: "x".repeat(2_000), messageCut: true });
  });

  it("shows the latest 100 timeline entries and how many there are", async () => {
    const id = await openIncident();
    await pool().query(
      `insert into public.incident_events (workspace_id, incident_id, seq, kind, details, created_at)
       select $1, $2, n, 'errors_added', '{"errors": 1, "fatal": 0}', now() from generate_series(2, 130) n`,
      [guest.workspaceId, id],
    );
    const { timeline } = await (await get(id)).json();
    expect(timeline.total).toBe(130);
    expect(timeline.items.map((event: { seq: number }) => event.seq)).toEqual(Array.from({ length: 100 }, (_, n) => 130 - n));
  });
});

describe("PATCH /api/incidents/{id}", () => {
  const ALL = ["open", "investigating", "resolved", "closed"];
  const ALLOWED: Record<string, string[]> = {
    open: ["investigating", "resolved", "closed"], investigating: ["resolved", "closed"], resolved: ["open", "closed"], closed: [],
  };

  it.each(ALL.flatMap((from) => ALL.map((to) => [from, to, ALLOWED[from]!.includes(to)] as const)))(
    "%s to %s: allowed is %s",
    async (from, to, allowed) => {
      const id = await openIncident();
      if (from !== "open") expect((await move(id, "open", from)).status).toBe(200);
      const before = await stored(id);

      const reply = await move(id, from, to);
      const after = await stored(id);
      if (!allowed) {
        expect(reply.status).toBe(409);
        expect(await reply.json()).toMatchObject({ code: "state_conflict", current: { id, status: from } });
        expect(after).toEqual(before);
        return;
      }
      expect(reply.status).toBe(200);
      const event = after.events.at(-1);
      expect(after.events).toHaveLength(before.events.length + 1);
      expect(event).toMatchObject({
        seq: before.events.length + 1, kind: "status_changed", details: { from, to }, actor_id: guest.userId,
      });
      expect(after.incident).toMatchObject({
        status: to,
        resolved_at: to === "resolved" ? event.created_at : to === "closed" ? before.incident.resolved_at : null,
        closed_at: to === "closed" ? event.created_at : null,
      });
      expect(await reply.json()).toMatchObject({
        id, status: to, moves: ALLOWED[to],
        timeline: { items: [{ by: "You", kind: "status_changed", details: { from, to }, at: event.created_at.toISOString() }, ...before.events.map(() => ({}))] },
      });
    },
  );

  it("refuses unknown fields, other statuses, bad JSON, another site and a stranger, and changes nothing", async () => {
    const id = await openIncident();
    const before = await stored(id);
    const good = { status: "closed", expectedStatus: "open" };
    const replies = [
      [await patch(id, { ...good, resolvedAt: "2020-01-01T00:00:00Z" }), 422],
      [await patch(id, { ...good, workspaceId: guest.workspaceId }), 422],
      [await patch(id, { status: "closed" }), 422],
      [await patch(id, { ...good, status: "deleted" }), 422],
      [await patch(id, "{"), 400],
      [await patch(id, good, {}), 403],
      [await patch(id, good, { origin: "https://evil.example" }), 403],
    ] as const;
    for (const [reply, status] of replies) expect(reply.status).toBe(status);
    current.browser.cookies.clear();
    expect((await patch(id, good)).status).toBe(401);
    expect((await get(id)).status).toBe(401);
    expect((await list()).status).toBe(401);
    expect(await stored(id)).toEqual(before);
  });

  it("stops after 100 status changes, except for closing", async () => {
    const id = await openIncident();
    await pool().query(
      `insert into public.incident_events (workspace_id, incident_id, seq, kind, details, created_at)
       select $1, $2, n + 1, 'status_changed', '{"from": "open", "to": "resolved"}', now() from generate_series(1, 99) n`,
      [guest.workspaceId, id],
    );
    expect((await move(id, "open", "resolved")).status).toBe(200);
    const before = await stored(id);
    const refused = await move(id, "resolved", "open");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ code: "rate_limited" });
    expect(await stored(id)).toEqual(before);
    expect((await move(id, "resolved", "closed")).status).toBe(200);
  });

  it("refuses to reopen while a newer incident for the same failure is active, and names it", async () => {
    const first = await openIncident();
    expect((await move(first, "open", "resolved")).status).toBe(200);
    const second = await openIncident();
    const before = [await stored(first), await stored(second)];

    const reply = await move(first, "resolved", "open");
    expect(reply.status).toBe(409);
    const body = await reply.json();
    expect(body).toMatchObject({
      code: "state_conflict", current: { id: first, status: "resolved", activeIncident: { id: second, number: 2 } },
    });
    expect(body.detail).toContain("#2");
    expect([await stored(first), await stored(second)]).toEqual(before);

    // Once the newer one has ended, the older one can be reopened.
    await move(second, "open", "resolved");
    expect((await move(first, "resolved", "open")).status).toBe(200);
  });
});

/** Holds the project's lock while `work` starts requests, then lets them go. `waiting(n)` waits until n are held up. */
async function whileLocked(work: (waiting: (count: number) => Promise<void>) => Promise<void>) {
  const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    await holder.query("begin");
    await holder.query("select private.lock_project($1)", [project]);
    const { rows } = await holder.query("select pg_backend_pid() as pid");
    await work((count) =>
      vi.waitFor(async () => {
        // Those behind the holder, and those behind them in the queue.
        const held = await holder.query(
          `with recursive held(pid) as (
             select $1::int union
             select a.pid from pg_stat_activity a join held h on h.pid = any(pg_blocking_pids(a.pid)))
           select count(*)::int - 1 as n from held`,
          [rows[0].pid],
        );
        expect(held.rows[0].n).toBe(count);
      }, { timeout: 20_000 }));
    await holder.query("commit");
  } finally {
    await holder.end();
  }
}

describe("changes that overlap", () => {
  it("two people change the same open incident: the second gets 409 and one entry is added", async () => {
    const id = await openIncident();
    // A second member of the same workspace.
    const colleague = await newGuest();
    await pool().query("delete from public.workspaces where id = $1", [colleague.workspaceId]);
    await pool().query("insert into public.memberships (workspace_id, user_id, role) values ($1, $2, 'guest')", [guest.workspaceId, colleague.userId]);

    let replies: Promise<Response>[] = [];
    await whileLocked(async (waiting) => {
      current.browser = guest.browser;
      replies = [move(id, "open", "investigating")];
      await waiting(1);
      current.browser = colleague.browser;
      replies.push(move(id, "open", "resolved"));
      await waiting(2);
    });
    const [first, second] = await Promise.all(replies);
    expect([first!.status, second!.status]).toEqual([200, 409]);
    expect(await second!.json()).toMatchObject({
      code: "state_conflict",
      current: { status: "investigating", timeline: { total: 2, items: [{ by: "A guest" }, { by: "OpsPilot" }] } },
    });
    const { incident, events: timeline } = await stored(id);
    expect(incident.status).toBe("investigating");
    expect(timeline.filter((event) => event.kind === "status_changed")).toMatchObject([{ actor_id: guest.userId }]);
  });

  it.each(["reopen", "batch"])("a reopen and an arriving batch, %s first: the batch is stored and one incident is active", async (order) => {
    const id = await openIncident();
    await move(id, "open", "resolved");
    let reopen!: Promise<Response>;
    let batch!: ReturnType<typeof send>;
    const start = { reopen: () => (reopen = move(id, "resolved", "open")), batch: () => (batch = send(10)) };
    await whileLocked(async (waiting) => {
      start[order as "reopen"]();
      await waiting(1);
      start[order === "reopen" ? "batch" : "reopen"]();
      await waiting(2);
    });
    const [reply, saved] = await Promise.all([reopen, batch]);
    expect(saved.accepted).toBe(10);
    expect((await incidents()).filter((i) => ["open", "investigating"].includes(i.status))).toHaveLength(1);
    if (order === "reopen") {
      expect(reply.status).toBe(200);
      expect(saved.opened).toEqual([]);
      expect((await events(id)).map((event) => event.kind)).toEqual(["opened", "status_changed", "status_changed", "errors_added"]);
    } else {
      expect(reply.status).toBe(409);
      expect((await reply.json()).current).toMatchObject({ status: "resolved", activeIncident: { id: saved.opened[0] } });
    }
  });

  it("without any arranged order, batches and reopenings never fail or leave two active incidents", async () => {
    const id = await openIncident();
    for (let round = 0; round < 5; round++) {
      await pool().query("update public.incidents set status = 'resolved', resolved_at = clock_timestamp() where workspace_id = $1 and status = 'open'", [guest.workspaceId]);
      const [reply, saved] = await Promise.all([move(id, "resolved", "open"), send(10)]);
      expect([200, 409]).toContain(reply.status);
      expect(saved.accepted).toBe(10);
      expect((await incidents()).filter((i) => i.status === "open")).toHaveLength(1);
    }
  });
});

describe("the command center", () => {
  it("counts active incidents, puts critical ones first and lists the latest activity", async () => {
    const { overview } = await import("@/server/incidents/overview");
    expect(await overview(guest)).toEqual({ total: 0, projects: 1, exampleId: null, open: 0, investigating: 0, critical: 0, attention: [], activity: [] });
    const all = await seedIncidents(pool(), guest.workspaceId, 48);
    const id = await openIncident();
    await move(id, "open", "investigating");
    const count = (test: (incident: (typeof all)[number]) => boolean) => all.filter(test).length;
    const active = (incident: { status: string }) => ["open", "investigating"].includes(incident.status);

    const result = await overview(guest);
    expect(result).toMatchObject({
      total: 49,
      open: count((i) => i.status === "open"),
      investigating: count((i) => i.status === "investigating") + 1,
      critical: count((i) => active(i) && i.severity === "critical"),
    });
    expect(result.attention.map((item) => item.id)).toEqual(
      all.filter((i) => active(i) && i.severity === "critical").slice(0, 5).map((i) => i.id),
    );
    expect(result.activity).toHaveLength(8);
    expect(result.activity.slice(0, 2)).toMatchObject([
      { incident: { id }, event: { seq: 2, by: "You", kind: "status_changed" } }, { incident: { id }, event: { seq: 1, by: "OpsPilot" } },
    ]);
  });
});
