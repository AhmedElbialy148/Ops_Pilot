import type { Pool } from "pg";

export type Seeded = { id: string; service: string; severity: string; status: string };

export const SERVICES = ["checkout", "search", "it's; odd\\ %_\""];

/**
 * Adds incidents of every service, severity and status in turn, oldest first. Groups of three open in the same
 * microsecond, and the groups are one microsecond apart. Fingerprints differ, so any number can be active.
 */
export async function seedIncidents(db: Pick<Pool, "query">, workspaceId: string, count: number, openedAt = "2026-12-01T10:00:00.123456Z") {
  const { rows } = await db.query(
    `with made as (
       insert into public.incidents (workspace_id, project_id, number, service, fingerprint, severity, title, status,
         error_threshold, window_minutes, opened_at, resolved_at, closed_at)
       select $1, p.id, last.number + n, s.service, 'seed:' || last.number + n,
         (array['critical', 'high'])[1 + n / 3 % 2], 'Repeated errors in ' || s.service, t.status, 10, 5, o.at,
         case when t.status = 'resolved' then o.at end, case when t.status = 'closed' then o.at end
       from public.projects p
       cross join (select coalesce(max(number), 0) as number from public.incidents where workspace_id = $1) last
       cross join generate_series(1, $2::int) n
       cross join lateral (select ($4::text[])[1 + n % 3] as service) s
       cross join lateral (select (array['open', 'investigating', 'resolved', 'closed'])[1 + n / 6 % 4] as status) t
       cross join lateral (select $3::timestamptz + make_interval(secs => (n / 3) * 0.000001) as at) o
       where p.workspace_id = $1 and p.kind = 'demo'
       returning *
     ), events as (
       insert into public.incident_events (workspace_id, incident_id, seq, kind, details, created_at)
       select workspace_id, id, 1, 'opened', '{"errors": 10, "fatal": 0}', opened_at from made
     )
     select id, service, severity, status from made order by opened_at desc, id desc`,
    [workspaceId, count, openedAt, SERVICES],
  );
  return rows as Seeded[];
}
