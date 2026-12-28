import type { Pool } from "pg";
import type { TicketStatus } from "@/server/tickets/vocabulary";
import { seedIncidents } from "../incidents/seed";

export type SeededTicket = { id: string; number: number; title: string; incidentId: string };

/**
 * Adds a ticket for each status, in this order, with the approval that each one needs. They belong to one new incident and
 * are titled "Ticket 1" and so on. Within a status they are in the order in which they are given.
 */
export async function seedTickets(db: Pick<Pool, "query">, workspaceId: string, statuses: TicketStatus[]): Promise<SeededTicket[]> {
  const [incident] = await seedIncidents(db, workspaceId, 1);
  const { rows } = await db.query(
    `with investigation as (
       insert into public.investigations (workspace_id, incident_id) values ($1, $2) returning id
     ), wanted as (
       select gen_random_uuid() as run_id, gen_random_uuid() as approval_id, status, n::int,
         (select coalesce(max(number), 0) from public.tickets where workspace_id = $1) + n as number
       from unnest($3::text[]) with ordinality w(status, n)
     ), run as (
       insert into public.runs (id, workspace_id, investigation_id, kind, status, finished_at)
       select run_id, $1, investigation.id, 'initial', 'completed', now() from wanted, investigation returning id
     ), approval as (
       insert into public.approvals (id, workspace_id, investigation_id, run_id, status, title, body, payload_hash, decided_by, decided_at)
       select approval_id, $1, investigation.id, run_id, 'approved', 'Ticket ' || number, E'First line of ' || number || E'.\n\nSecond part.',
         'sha256:' || repeat('0', 64), (select user_id from public.memberships where workspace_id = $1 limit 1), now()
       from wanted, investigation returning id, title, body
     )
     insert into public.tickets (workspace_id, incident_id, approval_id, number, title, body, status, position, created_at)
     select $1, $2, a.id, w.number, a.title, a.body, w.status,
       (select coalesce(max(position), 0) from public.tickets t where t.workspace_id = $1 and t.status = w.status)
         + row_number() over (partition by w.status order by w.n),
       now() + make_interval(secs => w.n * 0.001)
     from wanted w join approval a on a.id = w.approval_id
     returning id, number, title, incident_id as "incidentId"`,
    [workspaceId, incident!.id, statuses]);
  return (rows as SeededTicket[]).toSorted((a, b) => a.number - b.number);
}

/** The numbers of the tickets in each column, in their stored order. */
export async function storedBoard(db: Pick<Pool, "query">, workspaceId: string): Promise<Record<TicketStatus, number[]>> {
  const { rows } = await db.query(
    "select status, number from public.tickets where workspace_id = $1 order by position, id", [workspaceId]);
  const of = (status: TicketStatus) => rows.filter((row) => row.status === status).map((row) => row.number as number);
  return { open: of("open"), in_progress: of("in_progress"), done: of("done") };
}
