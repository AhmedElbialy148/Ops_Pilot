import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { pool } from "@/server/db/privileged";
import { advanceRun } from "@/server/runs/execute";
import type { TicketItem } from "@/server/tickets/list";
import { TICKET_STATUSES, type TicketStatus } from "@/server/tickets/vocabulary";
import { HOST, removeCreatedGuests, type Guest } from "../access/helpers";
import { decided, guest, investigated, owner, proposalOf, proposed, visitorOf } from "../runs/helpers";
import { seedTickets, storedBoard } from "./seed";

vi.mock("next/headers", async () => (await import("../runs/helpers")).headersMock());
vi.mock("next/server", async (original) => (await import("../runs/helpers")).serverMock(original as () => Promise<object>));

afterAll(removeCreatedGuests);

const list = (member: Guest, query = "") =>
  visitorOf(member, async () => (await import("@/app/api/tickets/route")).GET(new Request(`https://${HOST}/api/tickets${query}`)));
const patch = (member: Guest, id: string, body: unknown, headers: Record<string, string> = { origin: `https://${HOST}` }) =>
  visitorOf(member, async () => (await import("@/app/api/tickets/[id]/route")).PATCH(
    new Request(`https://${HOST}/api/tickets/x`, { method: "PATCH", headers: { host: HOST, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }),
    { params: Promise.resolve({ id }) }));
const rows = async ({ workspaceId }: Guest) =>
  (await pool().query("select * from public.tickets where workspace_id = $1 order by number", [workspaceId])).rows;
const auditOf = async ({ workspaceId }: Guest) =>
  (await pool().query("select actor_id, action, subject_id from public.audit_events where workspace_id = $1 and action like 'ticket%' order by id", [workspaceId])).rows;

/** A member with tickets #1, #2 and so on in these columns. */
async function withTickets(...statuses: TicketStatus[]) {
  const me = await guest();
  const tickets = await seedTickets(pool(), me.workspaceId, statuses);
  return { me, tickets, ids: tickets.map(({ id }) => id), board: () => storedBoard(pool(), me.workspaceId) };
}

describe.concurrent("moving a ticket", () => {
  it("puts it before the given ticket or at the end, and records who changed the status", async () => {
    const { me, ids, tickets, board } = await withTickets("open", "open", "done", "done");
    const reply = await patch(me, ids[0]!, { version: 1, status: "done", beforeId: ids[3] });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({
      id: ids[0], number: 1, title: "Ticket 1", body: "First line of 1.\n\nSecond part.", status: "done", position: 2, version: 2,
      incidentId: tickets[0]!.incidentId, updatedAt: expect.stringMatching(/^\d{4}-.*Z$/), beforeId: ids[3],
    });
    expect(await board()).toEqual({ open: [2], in_progress: [], done: [3, 1, 4] });
    expect(await auditOf(me)).toEqual([{ actor_id: me.userId, action: "ticket_done", subject_id: ids[0] }]);

    // A new status without a place means the end. An order within the column is not a change of status.
    expect(await (await patch(me, ids[1]!, { version: 1, status: "done" })).json()).toMatchObject({ position: 4, beforeId: null });
    expect((await patch(me, ids[1]!, { version: 2, beforeId: ids[2]!.toUpperCase() })).status).toBe(200);
    expect((await patch(me, ids[2]!, { version: 1, beforeId: null })).status).toBe(200);
    expect(await board()).toEqual({ open: [], in_progress: [], done: [2, 1, 4, 3] });
    expect((await auditOf(me)).map(({ action }) => action)).toEqual(["ticket_done", "ticket_done"]);
  });

  it("does not raise the version of tickets that only shift", async () => {
    const { me, ids, board } = await withTickets("open", "open", "open", "in_progress");
    expect((await patch(me, ids[3]!, { version: 1, status: "open", beforeId: ids[0] })).status).toBe(200);
    expect(await board()).toEqual({ open: [4, 1, 2, 3], in_progress: [], done: [] });
    const after = await rows(me);
    expect(after.map(({ version }) => version)).toEqual([1, 1, 1, 2]);
    for (const { created_at, updated_at } of after.slice(0, 3)) expect(updated_at - created_at).toBeLessThan(1_000);
    // So someone who was editing one of them can still save.
    expect((await patch(me, ids[1]!, { version: 1, title: "Still mine" })).status).toBe(200);
  });

  it("changes nothing when the ticket is there already", async () => {
    const { me, ids } = await withTickets("open", "open");
    const before = await rows(me);
    for (const body of [{ status: "open" }, { beforeId: ids[1] }, { status: "open", beforeId: ids[1] }, { title: "Ticket 1" }]) {
      const reply = await patch(me, ids[0]!, { version: 1, ...body });
      expect({ status: reply.status, version: (await reply.json()).version }).toEqual({ status: 200, version: 1 });
    }
    expect(await rows(me)).toEqual(before);
    expect(await auditOf(me)).toEqual([]);
  });

  it("lets only the first of two tabs move a card, and gives the other the stored ticket", async () => {
    const { me, ids, board } = await withTickets("open", "open", "done");
    expect((await patch(me, ids[0]!, { version: 1, status: "in_progress" })).status).toBe(200);
    const late = await patch(me, ids[0]!, { version: 1, status: "done", beforeId: ids[2], title: "Late" });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({
      code: "state_conflict", detail: "This ticket changed. The latest copy is included.",
      current: { id: ids[0], title: "Ticket 1", status: "in_progress", position: 1, version: 2, beforeId: null },
    });
    expect(await board()).toEqual({ open: [2], in_progress: [1], done: [3] });
    expect(await auditOf(me)).toHaveLength(1);
  });

  it("saves one of many moves of a card that are sent at once", async () => {
    const { me, ids } = await withTickets("open", "open");
    const replies = await Promise.all([...Array(8).keys()].map((n) => patch(me, ids[0]!, { version: 1, status: n % 2 ? "done" : "in_progress" })));
    expect(replies.map(({ status }) => status).toSorted()).toEqual([200, ...Array(7).fill(409)]);
    const saved = await replies.find(({ status }) => status === 200)!.json();
    expect((await rows(me))[0]).toMatchObject({ status: saved.status, version: 2 });
    expect(await auditOf(me)).toHaveLength(1);
  });

  it("keeps the places in a column different when many cards arrive at once, with a new ticket among them", async () => {
    const me = await owner();
    const run = await proposed(me);
    const tickets = await seedTickets(pool(), me.workspaceId, ["done", "done", "done", "done", "done", "done", "open"]);
    await decided(me, run.id);
    const [last, moved] = [tickets.at(-1)!, tickets.slice(0, -1)];
    const [replies] = await Promise.all([
      Promise.all(moved.map(({ id }, n) => patch(me, id, { version: 1, status: "open", beforeId: n % 2 ? last.id : null }))),
      advanceRun({ workspaceId: me.workspaceId, runId: run.id }),
    ]);
    expect(replies.map(({ status }) => status)).toEqual(Array(6).fill(200));
    const open = (await rows(me)).filter(({ status }) => status === "open");
    expect(open).toHaveLength(8);
    expect(new Set(open.map(({ position }) => position)).size).toBe(8);
    const order = (await storedBoard(pool(), me.workspaceId)).open;
    const before = order.slice(0, order.indexOf(last.number)).toSorted();
    expect(before).toEqual([moved[1]!.number, moved[3]!.number, moved[5]!.number]);
  });

  it("refuses a neighbour that is not in the column, and an own place before itself", async () => {
    const { me, ids } = await withTickets("open", "open", "done");
    const other = await withTickets("done");
    const before = await rows(me);
    for (const [id, body] of [
      [ids[0]!, { status: "done", beforeId: ids[1] }], [ids[0]!, { beforeId: ids[2] }], [ids[0]!, { beforeId: ids[0] }],
      [ids[0]!, { status: "done", beforeId: other.ids[0] }], [ids[0]!, { status: "done", beforeId: randomUUID() }],
    ] as const) {
      const reply = await patch(me, id, { version: 1, ...body });
      expect({ status: reply.status, body: await reply.json() }).toMatchObject({ status: 422, body: { code: "validation", errors: [{ field: "beforeId" }] } });
    }
    expect(await rows(me)).toEqual(before);
    expect(await auditOf(me)).toEqual([]);
  });

  it("stops a script that changes the status again and again", async () => {
    const { me, ids } = await withTickets("open");
    await pool().query(
      "insert into public.audit_events (workspace_id, action, subject_id) select $1, 'ticket_done', $2 from generate_series(1, 100)", [me.workspaceId, ids[0]]);
    const reply = await patch(me, ids[0]!, { version: 1, status: "done" });
    expect(reply.status).toBe(429);
    expect((await rows(me))[0]).toMatchObject({ status: "open", version: 1 });
    expect((await patch(me, ids[0]!, { version: 1, title: "Text still works" })).status).toBe(200);
  });
});

describe.concurrent("a script that changes tickets without end", () => {
  /** As if the ticket had been changed often, during the last hours. */
  const changed = (me: Guest, id: string, times: number, ago = "3 hours") =>
    pool().query("update public.tickets set version = 1 + $3::int, created_at = clock_timestamp() - $4::interval where workspace_id = $1 and id = $2", [me.workspaceId, id, times, ago]);

  it("cannot change a guest's ticket any more after 300 changes of any kind", async () => {
    const { me, ids } = await withTickets("open", "open", "done");
    await changed(me, ids[0]!, 299);
    expect((await patch(me, ids[0]!, { version: 300, body: "The last one." })).status).toBe(200);
    const before = await rows(me);
    for (const change of [{ body: "x".repeat(20_000) }, { title: "New" }, { beforeId: null }, { status: "done" }]) {
      const reply = await patch(me, ids[0]!, { version: 301, ...change });
      expect(reply.status, Object.keys(change)[0]).toBe(429);
      expect(reply.headers.get("retry-after")).toBeNull();
      expect(await reply.json()).toMatchObject({
        code: "rate_limited", detail: "This ticket has been changed 300 times, the most that the demo allows. It cannot be changed any more.",
      });
    }
    expect(await rows(me)).toEqual(before);
    expect(await auditOf(me)).toEqual([]);
    // Nothing would be written, so nothing is refused. The other tickets are not affected.
    expect((await patch(me, ids[0]!, { version: 301, body: "The last one." })).status).toBe(200);
    expect((await patch(me, ids[1]!, { version: 1, body: "Still possible" })).status).toBe(200);
  });

  it("lets only one of two simultaneous changes be the last one", async () => {
    const { me, ids } = await withTickets("open");
    await changed(me, ids[0]!, 299);
    const replies = await Promise.all(["a", "b"].map((body) => patch(me, ids[0]!, { version: 300, body })));
    expect(replies.map(({ status }) => status).toSorted()).toEqual([200, 409]);
    expect((await rows(me))[0].version).toBe(301);
  });

  it("is slowed down across all tickets of a guest", async () => {
    const { me, ids } = await withTickets("open", "open");
    await changed(me, ids[0]!, 60, "0 seconds");
    await changed(me, ids[1]!, 50, "0 seconds");
    const before = await rows(me);
    for (const [id, version] of [[ids[0]!, 61], [ids[1]!, 51]] as const) {
      const reply = await patch(me, id, { version, body: "Again" });
      expect(reply.status).toBe(429);
      const wait = Number(reply.headers.get("retry-after"));
      expect(wait).toBeGreaterThan(10);
      expect(wait).toBeLessThanOrEqual(31);
      expect((await reply.json()).detail).toBe(`Tickets were changed too often. Try again in ${wait} seconds.`);
    }
    expect(await rows(me)).toEqual(before);
    await pool().query("update public.tickets set created_at = created_at - interval '31 seconds' where workspace_id = $1", [me.workspaceId]);
    expect((await patch(me, ids[0]!, { version: 61, body: "Again" })).status).toBe(200);
  });

  it("the owner has a much higher limit", async () => {
    const me = await owner();
    const [ticket] = await seedTickets(pool(), me.workspaceId, ["open"]);
    await changed(me, ticket!.id, 9_999, "0 seconds");
    expect((await patch(me, ticket!.id, { version: 10_000, body: "The last one." })).status).toBe(200);
    const reply = await patch(me, ticket!.id, { version: 10_001, body: "One more" });
    expect(reply.status).toBe(429);
    expect((await reply.json()).detail).toBe("This ticket has been changed 10000 times. It cannot be changed any more.");
  });
});

describe.concurrent("editing a ticket", () => {
  it("saves title and body as typed, and leaves the approved text alone", async () => {
    const me = await owner();
    const run = await investigated(me);
    const approved = await proposalOf(run.id);
    const [ticket] = await rows(me);
    const body = "  Line one\n\n\tLine <b>two</b>  ";
    const reply = await patch(me, ticket.id, { version: 1, title: "  New title ", body });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ title: "New title", body, status: "open", version: 2, position: ticket.position });
    expect(await proposalOf(run.id)).toEqual(approved);
    expect((await (await list(me)).json()).items[0]).toMatchObject({ title: "New title", excerpt: "Line one Line <b>two</b>" });
    expect((await (await list(me, "?view=board")).json()).columns[0].items[0]).toMatchObject({ title: "New title", version: 2 });
    // Not a change of status.
    expect(await auditOf(me)).toEqual([]);
  });

  it("accepts the longest text, and refuses anything else that is not valid without changing the ticket", async () => {
    const { me, ids } = await withTickets("open", "open");
    const longest = "\n\u0001é".repeat(6_666);
    expect((await patch(me, ids[1]!, { version: 1, title: "x".repeat(200), body: longest })).status).toBe(200);
    const before = await rows(me);
    const refused: [unknown, string][] = [
      [{ title: "x" }, "version"], [{ version: 0, title: "x" }, "version"], [{ version: "1", title: "x" }, "version"], [{ version: 1 }, ""],
      [{ version: 1, title: "  " }, "title"], [{ version: 1, title: "x".repeat(201) }, "title"], [{ version: 1, title: "a\0" }, "title"],
      [{ version: 1, body: "" }, "body"], [{ version: 1, body: " \n" }, "body"], [{ version: 1, body: "x".repeat(20_001) }, "body"], [{ version: 1, body: "a\0" }, "body"],
      [{ version: 1, status: "closed" }, "status"], [{ version: 1, beforeId: "x" }, "beforeId"],
      ...["workspaceId", "approvalId", "incidentId", "number", "position", "id"].map((field): [unknown, string] => [{ version: 1, title: "x", [field]: randomUUID() }, field]),
    ];
    for (const [body, field] of refused) {
      const reply = await patch(me, ids[0]!, body);
      const problem = await reply.json();
      expect(reply.status, JSON.stringify(body).slice(0, 80)).toBe(422);
      if (field) expect(problem.errors.map((error: { field: string }) => error.field)).toEqual([field]);
    }
    expect((await (await patch(me, ids[0]!, { version: 1, status: "closed" })).json()).errors[0].message).toBe("Status must be open, in_progress or done.");
    expect((await patch(me, ids[0]!, "{")).status).toBe(400);
    expect((await patch(me, ids[0]!, { version: 1, body: "x".repeat(300_000) })).status).toBe(413);
    for (const headers of [{}, { origin: "https://evil.example" }] as Record<string, string>[]) expect((await patch(me, ids[0]!, { version: 1, title: "x" }, headers)).status).toBe(403);
    expect(await rows(me)).toEqual(before);
  });

  it("is refused without a session, and after the demo has ended", async () => {
    const { me, ids } = await withTickets("open");
    const before = await rows(me);
    const nobody = { ...me, browser: new (await import("../access/helpers")).Browser() };
    expect((await patch(nobody, ids[0]!, { version: 1, title: "x" })).status).toBe(401);
    expect((await list(nobody)).status).toBe(401);
    await pool().query("update public.workspaces set expires_at = now() - interval '1 second' where id = $1", [me.workspaceId]);
    expect(await (await patch(me, ids[0]!, { version: 1, title: "x" })).json()).toMatchObject({ status: 401, code: "workspace_expired" });
    expect(await rows(me)).toEqual(before);
  });
});

describe.concurrent("reading tickets", () => {
  it("lists them newest first with filters and pages", async () => {
    const { me, tickets, ids } = await withTickets("open", "done", "open", "in_progress", "open");
    const [more] = await seedTickets(pool(), me.workspaceId, ["open"]);
    const read = async (query: string): Promise<{ items: TicketItem[]; nextCursor: string | null }> => (await list(me, query)).json();
    const all = await read("");
    expect(all.nextCursor).toBeNull();
    expect(all.items.map(({ number }) => number)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(all.items.at(-1)).toEqual({
      id: ids[0], number: 1, title: "Ticket 1", excerpt: "First line of 1. Second part.", status: "open", position: 1, version: 1,
      createdAt: expect.stringMatching(/Z$/), incident: { id: tickets[0]!.incidentId, number: 1, title: expect.stringContaining("Repeated errors") },
    });
    expect((await read("?status=open")).items.map(({ number }) => number)).toEqual([6, 5, 3, 1]);
    expect((await read(`?incident=${more!.incidentId}`)).items.map(({ number }) => number)).toEqual([6]);
    expect((await read(`?incident=${randomUUID()}`)).items).toEqual([]);

    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page = await read(`?limit=4${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.items.map(({ number }) => number));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([6, 5, 4, 3, 2, 1]);

    for (const query of ["?status=closed", "?status=open&status=done", "?incident=x", "?limit=0", "?limit=101", "?cursor=x", "?workspaceId=1", "?view=table", "?view=board&status=open"]) {
      expect((await list(me, query)).status, query).toBe(422);
    }
  });

  it("gives the board every column in its order, with real counts when a column is cut", async () => {
    const { me, ids } = await withTickets("open", "done", ...Array<TicketStatus>(103).fill("in_progress"));
    await patch(me, ids[4]!, { version: 1, beforeId: ids[2] });
    const { columns } = await (await list(me, "?view=board")).json();
    expect(columns.map(({ status, total, items }: { status: string; total: number; items: unknown[] }) => [status, total, items.length]))
      .toEqual([["open", 1, 1], ["in_progress", 103, 100], ["done", 1, 1]]);
    expect(columns[1].items.slice(0, 4).map(({ number }: TicketItem) => number)).toEqual([5, 3, 4, 6]);
    expect(columns[1].nextId).toBe(ids[102]);
    expect(columns[0].nextId).toBeNull();
    expect(columns.map(({ status }: { status: string }) => status)).toEqual([...TICKET_STATUSES]);
  });
});
