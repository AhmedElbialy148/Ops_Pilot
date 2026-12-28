import "server-only";
import type { PoolClient } from "pg";
import { z } from "zod";
import { findApproval, type Approval } from "@/server/approvals/approval";
import { pool } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import type { TicketStatus } from "./vocabulary";

type Db = Pick<PoolClient, "query">;

/** Who is looking. Always from the verified session. */
export type Viewer = { workspaceId: string; userId: string };

/** A ticket as the API returns it. People and an AI wrote its text: show it, never interpret it. */
export type Ticket = {
  id: string;
  number: number;
  title: string;
  body: string;
  status: TicketStatus;
  /** Orders the column. The numbers can have gaps. */
  position: number;
  /** A change has to name it. */
  version: number;
  incidentId: string;
  updatedAt: string;
  /** The ticket after it in the column, or null when it is the last one. */
  beforeId: string | null;
};

export const ticketNotFound = () => new ProblemError("not_found", "Ticket not found.");
export const isTicketId = (id: string) => z.guid().safeParse(id).success;

/** Null when it does not exist or belongs to another workspace; the two must look the same to the caller. */
export async function findTicket(workspaceId: string, id: string, db: Db = pool()): Promise<Ticket | null> {
  if (!isTicketId(id)) return null;
  const { rows: [row] } = await db.query(
    `select t.id, t.number, t.title, t.body, t.status, t.position, t.version, t.incident_id, t.updated_at,
       (select n.id from public.tickets n
        where n.workspace_id = t.workspace_id and n.status = t.status and (n.position, n.id) > (t.position, t.id)
        order by n.position, n.id limit 1) as before_id
     from public.tickets t where t.workspace_id = $1 and t.id = $2`, [workspaceId, id]);
  if (!row) return null;
  const { incident_id, updated_at, before_id, ...ticket } = row;
  return { ...ticket, incidentId: incident_id, updatedAt: updated_at.toISOString(), beforeId: before_id };
}

/** Links that know only the number, such as those in a trace, use it in the address. */
export async function ticketIdByNumber(workspaceId: string, number: string): Promise<string | null> {
  if (!/^[1-9]\d{0,8}$/.test(number)) return null;
  const { rows: [row] } = await pool().query("select id from public.tickets where workspace_id = $1 and number = $2", [workspaceId, number]);
  return row?.id ?? null;
}

export type TicketOrigin = { createdAt: string; approval: Approval };

/** Where a ticket comes from: its incident, and who approved it. */
export async function ticketOrigin(viewer: Viewer, id: string): Promise<TicketOrigin | null> {
  if (!isTicketId(id)) return null;
  const { rows: [row] } = await pool().query(
    "select approval_id, created_at from public.tickets where workspace_id = $1 and id = $2", [viewer.workspaceId, id]);
  const approval = row && (await findApproval(viewer, row.approval_id));
  return approval ? { createdAt: row.created_at.toISOString(), approval } : null;
}
