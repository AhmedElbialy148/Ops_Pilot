import "server-only";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { Session } from "@/server/auth/session";
import { transaction } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { parse } from "@/server/http/validate";
import { findTicket, isTicketId, ticketNotFound, type Ticket, type Viewer } from "./ticket";
import { MAX_BODY, MAX_TITLE, TICKET_STATUSES, type TicketStatus } from "./vocabulary";

/** Stops a script from filling the database with audit entries, as for incidents. */
const MAX_STATUS_CHANGES = 100;
/** Of one ticket, whatever is changed. Every change leaves an old copy of its text in the database for a while. */
const MAX_CHANGES = { guest: 300, owner: 10_000 };
/** Of all tickets in a guest's workspace: this many at once, and then as many more each minute since the first ticket. */
const GUEST_BURST = 100;
const GUEST_CHANGES_PER_MINUTE = 20;

const storable = (text: string) => !text.includes("\0");
const NOT_STORABLE = "This text contains a character that cannot be saved.";

const changeSchema = z.strictObject({
  /** Of the copy that the person saw. */
  version: z.number().int().min(1).max(2_147_483_647),
  title: z.string().trim().min(1, "Enter a title.").max(MAX_TITLE, `Use at most ${MAX_TITLE} characters.`)
    .refine(storable, NOT_STORABLE).optional(),
  // Kept as typed. Line breaks and spaces are part of it.
  body: z.string().max(MAX_BODY, `Use at most ${MAX_BODY} characters.`)
    .refine((text) => text.trim() !== "", "Enter a text.").refine(storable, NOT_STORABLE).optional(),
  status: z.enum(TICKET_STATUSES, "Status must be open, in_progress or done.").optional(),
  /** The ticket it is placed before, or null for the end of the column. */
  beforeId: z.guid().toLowerCase().nullable().optional(),
});

/**
 * Edits or moves a ticket, or refuses with the current copy and changes nothing. Without `beforeId`, a new status puts it at
 * the end of that column.
 *
 * Positions count from 1 in the order of the column. A move writes the positions of its target column again, for those rows
 * that differ, and leaves a gap where the ticket came from. Tickets that only shift keep their version, so nobody who is
 * editing one of them is refused.
 */
export async function updateTicket(viewer: Viewer & Pick<Session, "role">, ticketId: string, input: unknown): Promise<Ticket> {
  if (!isTicketId(ticketId)) throw ticketNotFound();
  const id = ticketId.toLowerCase();
  const { version, title, body, status, beforeId } = parse(changeSchema, input);
  if (title === undefined && body === undefined && status === undefined && beforeId === undefined) {
    throw new ProblemError("validation", "Send at least one change.");
  }
  const { workspaceId, userId, role } = viewer;

  return transaction(async (db) => {
    // The workspace first, as everywhere: the audit entry refers to it, and it could be about to be deleted.
    await db.query("select 1 from public.workspaces where id = $1 for key share", [workspaceId]);
    // The lock of private.create_ticket, which takes the last position of a column. Before any ticket is locked.
    await db.query("select pg_advisory_xact_lock(hashtextextended('ticket_number:' || $1::uuid, 0))", [workspaceId]);
    await db.query("select 1 from public.tickets where workspace_id = $1 and id = $2 for no key update", [workspaceId, id]);
    const stored = await findTicket(workspaceId, id, db);
    if (!stored) throw ticketNotFound();
    if (stored.version !== version) {
      throw new ProblemError("state_conflict", "This ticket changed. The latest copy is included.", { current: stored });
    }

    const to = status ?? stored.status;
    const next = { title: title ?? stored.title, body: body ?? stored.body, status: to, position: stored.position };
    const moved = to !== stored.status || (beforeId !== undefined && beforeId !== stored.beforeId);
    if (!moved && next.title === stored.title && next.body === stored.body) return stored;
    await requireChangesLeft(db, workspaceId, stored, role);
    if (to !== stored.status) await requireStatusChangesLeft(db, workspaceId, id);
    if (moved) next.position = await place(db, workspaceId, id, to, beforeId ?? null);

    await db.query(
      `update public.tickets set title = $3, body = $4, status = $5, position = $6, version = version + 1, updated_at = clock_timestamp()
       where workspace_id = $1 and id = $2`,
      [workspaceId, id, next.title, next.body, next.status, next.position]);
    if (to !== stored.status) {
      await db.query(
        "insert into public.audit_events (workspace_id, actor_id, action, subject_id, created_at) values ($1, $2, $3, $4, clock_timestamp())",
        [workspaceId, userId, `ticket_${to}`, id]);
    }
    return (await findTicket(workspaceId, id, db))!;
  });
}

/** Makes room for the ticket in the column and returns its position. The caller holds the lock of the workspace's tickets. */
async function place(db: PoolClient, workspaceId: string, id: string, status: TicketStatus, beforeId: string | null): Promise<number> {
  const { rows } = await db.query(
    "select id from public.tickets where workspace_id = $1 and status = $2 and id <> $3 order by position, id", [workspaceId, status, id]);
  const order: string[] = rows.map((row) => row.id);
  const index = beforeId === null ? order.length : order.indexOf(beforeId);
  if (index < 0) {
    const message = "This ticket is not in the column.";
    throw new ProblemError("validation", message, { errors: [{ field: "beforeId", message }] });
  }
  order.splice(index, 0, id);
  await db.query(
    `update public.tickets t set position = o.position
     from unnest($2::uuid[]) with ordinality o(id, position)
     where t.workspace_id = $1 and t.id = o.id and t.id <> $3 and t.position <> o.position`, [workspaceId, order, id]);
  return index + 1;
}

/** The caller holds the lock of the workspace's tickets, so simultaneous changes cannot pass a limit together. */
async function requireChangesLeft(db: PoolClient, workspaceId: string, { version }: Ticket, role: Session["role"]): Promise<void> {
  // A new ticket has version 1.
  if (version > MAX_CHANGES[role]) {
    const why = role === "guest" ? ", the most that the demo allows" : "";
    throw new ProblemError("rate_limited", `This ticket has been changed ${MAX_CHANGES[role]} times${why}. It cannot be changed any more.`);
  }
  if (role !== "guest") return;
  const { rows: [{ over }] } = await db.query(
    `select (sum(version - 1) - $2::int - extract(epoch from clock_timestamp() - min(created_at)) / 60 * $3::int)::float8 as over
     from public.tickets where workspace_id = $1`, [workspaceId, GUEST_BURST, GUEST_CHANGES_PER_MINUTE]);
  if (over >= 0) {
    const retryAfterSeconds = Math.floor((over / GUEST_CHANGES_PER_MINUTE) * 60) + 1;
    throw new ProblemError("rate_limited", `Tickets were changed too often. Try again in ${retryAfterSeconds} seconds.`, { retryAfterSeconds });
  }
}

async function requireStatusChangesLeft(db: PoolClient, workspaceId: string, id: string): Promise<void> {
  const { rows: [{ changes }] } = await db.query(
    `select count(*)::int as changes from public.audit_events
     where workspace_id = $1 and subject_id = $2 and action = any ($3)`,
    [workspaceId, id, TICKET_STATUSES.map((status) => `ticket_${status}`)]);
  if (changes >= MAX_STATUS_CHANGES) {
    throw new ProblemError("rate_limited", `The status has changed ${MAX_STATUS_CHANGES} times. It cannot be changed any more.`);
  }
}
