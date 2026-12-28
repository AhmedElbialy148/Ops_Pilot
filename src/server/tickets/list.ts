import "server-only";
import { z } from "zod";
import { pool } from "@/server/db/privileged";
import { parse } from "@/server/http/validate";
import { cursor, encodeCursor, pageLimit } from "@/server/traces/list";
import { excerpt, EXCERPT_FROM, TICKET_STATUSES, type TicketStatus } from "./vocabulary";

/** A ticket in the table or on the board. */
export type TicketItem = {
  id: string;
  number: number;
  title: string;
  /** The start of its text, on one line. */
  excerpt: string;
  status: TicketStatus;
  position: number;
  version: number;
  createdAt: string;
  incident: { id: string; number: number; title: string };
};

export type TicketList = {
  items: TicketItem[];
  /** Send it back as `cursor` for the next, older tickets. Null on the last page. */
  nextCursor: string | null;
};

export type TicketColumn = {
  status: TicketStatus;
  /** Every ticket with this status, also those that are not in `items`. */
  total: number;
  /** In their stored order, at most COLUMN_LIMIT. */
  items: TicketItem[];
  /** The first ticket that is not in `items`, or null. */
  nextId: string | null;
};

export type TicketBoard = { columns: TicketColumn[] };

export const COLUMN_LIMIT = 100;

const COLUMNS = `t.id, t.number, t.title, left(t.body, ${EXCERPT_FROM}) as start, t.status, t.position, t.version, t.created_at,
  i.id as incident_id, i.number as incident_number, i.title as incident_title`;
const TABLES = "public.tickets t join public.incidents i on i.id = t.incident_id and i.workspace_id = t.workspace_id";

type Row = {
  id: string; number: number; title: string; start: string; status: TicketStatus; position: number; version: number; created_at: Date;
  incident_id: string; incident_number: number; incident_title: string;
};

const toItem = (row: Row): TicketItem => ({
  id: row.id, number: row.number, title: row.title, excerpt: excerpt(row.start), status: row.status, position: row.position,
  version: row.version, createdAt: row.created_at.toISOString(),
  incident: { id: row.incident_id, number: row.incident_number, title: row.incident_title },
});

const querySchema = z.strictObject({
  status: z.enum(TICKET_STATUSES).optional(),
  incident: z.guid("This is not the ID of an incident.").optional(),
  limit: pageLimit,
  cursor: cursor.optional(),
});

/** Newest first. `input` holds the raw query parameters: status, incident, limit and cursor. */
export async function listTickets(workspaceId: string, input: unknown): Promise<TicketList> {
  const { status, incident, limit, cursor: after } = parse(querySchema, input);
  const values: unknown[] = [workspaceId];
  const where = ["t.workspace_id = $1"];
  const param = (value: unknown) => `$${values.push(value)}`;
  if (status) where.push(`t.status = ${param(status)}`);
  if (incident) where.push(`t.incident_id = ${param(incident)}`);
  if (after) where.push(`(t.created_at, t.id) < (${param(after.createdAt)}::timestamptz, ${param(after.id)}::uuid)`);

  // One more than asked for, to know whether there is a next page.
  const { rows } = await pool().query(
    `select ${COLUMNS}, to_char(t.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as exact
     from ${TABLES} where ${where.join(" and ")}
     order by t.created_at desc, t.id desc limit ${param(limit + 1)}`, values);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(toItem),
    nextCursor: rows.length > limit ? encodeCursor({ createdAt: last.exact, id: last.id }) : null,
  };
}

const boardSchema = z.strictObject({ view: z.literal("board") });

/** Every column in its stored order. One statement, so that a ticket that is being moved is in exactly one column. */
export async function readBoard(workspaceId: string, input: unknown = { view: "board" }): Promise<TicketBoard> {
  parse(boardSchema, input);
  const { rows } = await pool().query(
    `select ${COLUMNS}, t.total
     from (select *, count(*) over (partition by status)::int as total,
             row_number() over (partition by status order by position, id) as place
           from public.tickets where workspace_id = $1) t
     join public.incidents i on i.id = t.incident_id and i.workspace_id = t.workspace_id
     where t.place <= $2 order by t.place`, [workspaceId, COLUMN_LIMIT + 1]);
  return {
    columns: TICKET_STATUSES.map((status) => {
      const all = rows.filter((row) => row.status === status);
      return { status, total: all[0]?.total ?? 0, items: all.slice(0, COLUMN_LIMIT).map(toItem), nextId: all[COLUMN_LIMIT]?.id ?? null };
    }),
  };
}
