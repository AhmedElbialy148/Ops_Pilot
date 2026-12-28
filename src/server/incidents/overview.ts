import "server-only";
import { pool } from "@/server/db/privileged";
import { RECORDED_EXAMPLE } from "@/server/evidence/recorded";
import { EVENT_ACTOR, toEvent, type IncidentEvent, type IncidentLink } from "./incident";
import { ITEM_COLUMNS, ITEM_TABLES, toItem, type QueueItem } from "./queue";
import { projectSql, type ProjectRef, type Viewer } from "./vocabulary";

const ATTENTION = 5;
const RECENT = 8;

export type Overview = {
  /** All incidents there have ever been, active or not. */
  total: number;
  /** Apps in the workspace. Only with more than one does their name say anything. */
  projects: number;
  /** The incident of the recorded example that a new demo starts with. */
  exampleId: string | null;
  open: number;
  investigating: number;
  /** Critical ones among the open and investigating. */
  critical: number;
  /** Active incidents, critical ones first, then the newest. */
  attention: QueueItem[];
  /** The latest timeline entries of all incidents. */
  activity: { incident: IncidentLink & { service: string; project: ProjectRef }; event: IncidentEvent }[];
};

export async function overview(viewer: Viewer): Promise<Overview> {
  const [counts, attention, activity] = await Promise.all([
    pool().query(
      `select count(*)::int as total,
              (select count(*) from public.projects p where p.workspace_id = $1)::int as projects,
              (count(*) filter (where status = 'open'))::int as open,
              (count(*) filter (where status = 'investigating'))::int as investigating,
              (count(*) filter (where status in ('open', 'investigating') and severity = 'critical'))::int as critical,
              (select v.incident_id from public.runs r
               join public.investigations v on v.id = r.investigation_id and v.workspace_id = r.workspace_id
               where r.workspace_id = $1 and r.notices @> $2 limit 1) as "exampleId"
       from public.incidents where workspace_id = $1`,
      [viewer.workspaceId, JSON.stringify([{ code: RECORDED_EXAMPLE }])],
    ),
    pool().query(
      `select ${ITEM_COLUMNS} from ${ITEM_TABLES}
       where i.workspace_id = $1 and i.status in ('open', 'investigating')
       order by i.severity = 'critical' desc, i.opened_at desc, i.id desc limit ${ATTENTION}`,
      [viewer.workspaceId],
    ),
    // The latest of each incident first: timelines are indexed by incident, not by time.
    pool().query(
      `select i.id, i.number, i.service, ${projectSql("p")} as project, e.* from ${ITEM_TABLES} cross join lateral (
         select e.seq, e.kind, e.details, e.created_at, ${EVENT_ACTOR}
         from public.incident_events e where e.incident_id = i.id order by e.seq desc limit ${RECENT}) e
       where i.workspace_id = $1 order by e.created_at desc, i.number desc, e.seq desc limit ${RECENT}`,
      [viewer.workspaceId],
    ),
  ]);
  return {
    ...counts.rows[0],
    attention: attention.rows.map(toItem),
    activity: activity.rows.map(({ id, number, service, project, ...event }) => ({
      incident: { id, number, service, project },
      event: toEvent(event, viewer),
    })),
  };
}
