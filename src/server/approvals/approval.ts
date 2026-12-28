import "server-only";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { parse } from "@/server/http/validate";
import { cursor, encodeCursor, pageLimit } from "@/server/traces/list";
import { expireProposals } from "./expiry";
import { APPROVAL_STATUSES, type ApprovalStatus } from "./vocabulary";

type Db = Pick<PoolClient, "query">;

/** A proposed ticket and what became of it. An AI wrote its text: show it, never interpret it. */
export type Approval = {
  id: string;
  runId: string;
  status: ApprovalStatus;
  /** Exactly what the ticket will say. */
  title: string;
  body: string;
  /** A decision has to name it. */
  payloadHash: string;
  createdAt: string;
  expiresAt: string;
  incident: { id: string; number: number; title: string };
  /** Null unless a person decided. `by` is in words, such as "You". */
  decision: { by: string; at: string; reason: string | null } | null;
  /** Null until it was created, a moment after the approval. */
  ticket: { id: string; number: number } | null;
};

export type ApprovalList = {
  items: Approval[];
  /** Send it back as `cursor` for the next, older proposals. Null on the last page. */
  nextCursor: string | null;
};

export const approvalNotFound = () => new ProblemError("not_found", "Approval not found.");

/** One approval as JSON, from APPROVAL_TABLES. toApproval() reads it. */
export const APPROVAL_JSON = `jsonb_build_object(
  'id', a.id, 'runId', a.run_id, 'status', a.status, 'title', a.title, 'body', a.body, 'payloadHash', a.payload_hash,
  'createdAt', a.created_at, 'expiresAt', a.expires_at, 'reason', a.reason, 'decidedAt', a.decided_at, 'decidedBy', a.decided_by,
  'role', (select m.role from public.memberships m where m.user_id = a.decided_by and m.workspace_id = a.workspace_id),
  'incident', jsonb_build_object('id', i.id, 'number', i.number, 'title', i.title),
  'ticket', (select jsonb_build_object('id', t.id, 'number', t.number) from public.tickets t
             where t.approval_id = a.id and t.workspace_id = a.workspace_id))`;
export const APPROVAL_TABLES = `public.approvals a
  join public.investigations v on v.id = a.investigation_id and v.workspace_id = a.workspace_id
  join public.incidents i on i.id = v.incident_id and i.workspace_id = a.workspace_id`;

export type ApprovalRow = Omit<Approval, "decision"> & {
  reason: string | null; decidedAt: string | null; decidedBy: string | null; role: "guest" | "owner" | null;
};

/** Without `viewerId`, nobody is called "You". */
export function toApproval({ reason, decidedAt, decidedBy, role, ...row }: ApprovalRow, viewerId?: string): Approval {
  const time = (value: string) => new Date(value).toISOString();
  return {
    ...row, createdAt: time(row.createdAt), expiresAt: time(row.expiresAt),
    decision: decidedAt && { by: personOf(decidedBy, role, viewerId), at: time(decidedAt), reason } || null,
  };
}

/** The words of the incident's timeline. */
export const personOf = (id: string | null, role: "guest" | "owner" | null, viewerId?: string) =>
  id !== null && id === viewerId ? "You" : role === "owner" ? "The owner" : role === "guest" ? "A guest" : "A former member";

type Viewer = { workspaceId: string; userId: string };

/** Null when it does not exist or belongs to another workspace; the two must look the same to the caller. */
export async function findApproval({ workspaceId, userId }: Viewer, id: string, db: Db = pool()): Promise<Approval | null> {
  const { rows: [row] } = await db.query(
    `select ${APPROVAL_JSON} as approval from ${APPROVAL_TABLES} where a.workspace_id = $1 and a.id = $2`, [workspaceId, id]);
  return row ? toApproval(row.approval, userId) : null;
}

/**
 * The waiting proposals whose run has not paused yet, by ID. That lasts a moment, or, when its server stopped in between,
 * until someone follows the run. Read it after the list, so that none of its items is missed.
 */
export async function notPaused(workspaceId: string): Promise<Set<string>> {
  const { rows } = await pool().query(
    `select a.id from public.approvals a join public.runs r on r.id = a.run_id and r.workspace_id = a.workspace_id
     where a.workspace_id = $1 and a.status = 'pending' and r.status in ('queued', 'running')`, [workspaceId]);
  return new Set(rows.map(({ id }) => id));
}

const querySchema = z.strictObject({
  status: z.enum(APPROVAL_STATUSES).optional(),
  limit: pageLimit,
  cursor: cursor.optional(),
});

/** Newest first. `input` holds the raw query parameters: status, limit and cursor. `past` leaves out those that wait. */
export async function listApprovals(
  { workspaceId, userId }: Viewer, input: unknown, { past = false } = {},
): Promise<ApprovalList> {
  const { status, limit, cursor: after } = parse(querySchema, input);
  await expireProposals(workspaceId);
  const values: unknown[] = [workspaceId];
  const where = ["a.workspace_id = $1"];
  const param = (value: unknown) => `$${values.push(value)}`;
  if (status) where.push(`a.status = ${param(status)}`);
  if (past) where.push("a.status <> 'pending'");
  if (after) where.push(`(a.created_at, a.id) < (${param(after.createdAt)}::timestamptz, ${param(after.id)}::uuid)`);

  // One more than asked for, to know whether there is a next page.
  const { rows } = await pool().query(
    `select a.id, ${APPROVAL_JSON} as approval, to_char(a.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as exact
     from ${APPROVAL_TABLES} where ${where.join(" and ")}
     order by a.created_at desc, a.id desc limit ${param(limit + 1)}`, values);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => toApproval(row.approval, userId)),
    nextCursor: rows.length > limit ? encodeCursor({ createdAt: last.exact, id: last.id }) : null,
  };
}
