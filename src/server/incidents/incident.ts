import "server-only";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { describeRule } from "@/server/intake/intake";
import { isAround, momentOf } from "./around";
import { MOVES, projectSql, type ProjectRef, type Severity, type Status, type Viewer } from "./vocabulary";

type Db = Pick<PoolClient, "query">;

const MAX_EVENTS = 100;
/** On each side of the moment the incident opened. */
const MAX_LOGS = 100;
const MAX_CHANGES = 50;
const MAX_MESSAGE = 2_000;

type EventDetails =
  | { kind: "opened" | "errors_added"; details: { errors: number; fatal: number } }
  | { kind: "status_changed"; details: { from: Status; to: Status } };

export type IncidentEvent = EventDetails & {
  seq: number;
  /** Who did it, in words. */
  by: string;
  at: string;
};

export type IncidentLink = { id: string; number: number };

export type Incident = {
  id: string;
  number: number;
  title: string;
  service: string;
  severity: Severity;
  status: Status;
  /** The statuses it can change to from here. */
  moves: readonly Status[];
  rule: string;
  openedAt: string;
  resolvedAt: string | null;
  closedAt: string | null;
  /** The last incident for the same failure before this one. */
  previous: IncidentLink | null;
  /** Newest first. `total` goes up with every change of the incident, so a higher one means a newer copy. */
  timeline: { items: IncidentEvent[]; total: number };
};

export type IncidentOfProject = Incident & { project: ProjectRef };

export type Evidence = {
  /** Oldest first. `truncated` means only those closest to the opening are included. */
  logs: { items: LogLine[]; truncated: boolean };
  /** Newest first, from every service of the project. */
  changes: { items: ChangeLine[]; truncated: boolean };
};
export type LogLine = { id: string; at: string; level: string; message: string; messageCut: boolean };
export type ChangeLine = {
  id: string; at: string; service: string; kind: string; reference: string; summary: string; url: string | null;
};

export const incidentNotFound = () => new ProblemError("not_found", "Incident not found.");

export const isIncidentId = (id: string) => z.guid().safeParse(id).success;

/** Null when it does not exist or belongs to another workspace; the two must look the same to the caller. */
export async function findIncident(viewer: Viewer, id: string, db: Db = pool()): Promise<IncidentOfProject | null> {
  if (!isIncidentId(id)) return null;
  // One statement, so that the status and the timeline are from the same moment.
  const { rows } = await db.query(
    `select i.id, i.number, i.title, i.service, i.severity, i.status, i.error_threshold, i.window_minutes,
            i.opened_at, i.resolved_at, i.closed_at, ${projectSql("p")} as project, before.id as previous_id, before.number as previous_number,
            (select jsonb_agg(e order by e.seq desc) from (
               select e.seq, e.kind, e.details, e.created_at, ${EVENT_ACTOR}
               from public.incident_events e where e.incident_id = i.id and e.workspace_id = $1
               order by e.seq desc limit ${MAX_EVENTS}) e) as events
     from public.incidents i
     join public.projects p on p.workspace_id = i.workspace_id and p.id = i.project_id
     left join public.incidents before on before.id = i.previous_incident_id and before.workspace_id = i.workspace_id
     where i.workspace_id = $1 and i.id = $2`,
    [viewer.workspaceId, id],
  );
  const row = rows[0];
  if (!row) return null;
  const items: IncidentEvent[] = (row.events ?? []).map((event: EventRow) => toEvent(event, viewer));
  return {
    id: row.id,
    project: row.project,
    number: row.number,
    title: row.title,
    service: row.service,
    severity: row.severity,
    status: row.status,
    moves: MOVES[row.status as Status],
    rule: describeRule(row.error_threshold, row.window_minutes),
    openedAt: row.opened_at.toISOString(),
    resolvedAt: row.resolved_at?.toISOString() ?? null,
    closedAt: row.closed_at?.toISOString() ?? null,
    previous: row.previous_id && { id: row.previous_id, number: row.previous_number },
    timeline: { items, total: items[0]?.seq ?? 0 },
  };
}

/** Columns that toEvent() needs besides those of `e`, an incident_events row. */
export const EVENT_ACTOR = `e.actor_id,
  (select m.role from public.memberships m where m.user_id = e.actor_id and m.workspace_id = e.workspace_id) as actor_role`;

export type EventRow = EventDetails & {
  seq: number;
  created_at: string | Date;
  actor_id: string | null;
  actor_role: "guest" | "owner" | null;
};

export function toEvent(row: EventRow, viewer: Viewer): IncidentEvent {
  const { seq, kind, details, created_at, actor_id, actor_role } = row;
  const by =
    actor_id === null ? "OpsPilot"
    : actor_id === viewer.userId ? "You"
    : actor_role === "owner" ? "The owner"
    : actor_role === "guest" ? "A guest"
    : "A former member";
  return { seq, by, at: new Date(created_at).toISOString(), ...({ kind, details } as EventDetails) };
}

/**
 * Logs of the failing service and changes anywhere in the project, from around the time the incident opened.
 * isAround() says what belongs to that time. All of it is text from outside: show it, never interpret it.
 */
export async function incidentEvidence({ workspaceId }: Viewer, id: string): Promise<Evidence> {
  const logRange = ["i.opened_at - make_interval(mins => greatest(30, i.window_minutes))", "i.opened_at + interval '30 minutes'"] as const;
  const logsOn = (after: boolean) => `
    (select l.*, ${after} as after
     from public.incidents i cross join lateral (
       select l.id, l.occurred_at, ${momentOf("l", ...logRange)} as moment, l.level, left(l.message, ${MAX_MESSAGE}) as message,
              length(l.message) > ${MAX_MESSAGE} as cut
       from public.log_events l
       where l.workspace_id = i.workspace_id and l.project_id = i.project_id and l.service = i.service
         and ${isAround("l", ...logRange)} and ${momentOf("l", ...logRange)} ${after ? ">" : "<="} i.opened_at
       order by moment ${after ? "" : "desc"}, l.id ${after ? "" : "desc"} limit ${MAX_LOGS + 1}) l
     where i.workspace_id = $1 and i.id = $2)`;
  const changeRange = ["i.opened_at - interval '24 hours'", "i.opened_at + interval '30 minutes'"] as const;
  const [logs, changes] = await Promise.all([
    pool().query(`${logsOn(false)} union all ${logsOn(true)} order by moment, id`, [workspaceId, id]),
    pool().query(
      `select c.id, c.occurred_at, c.service, c.kind, c.reference, c.summary, c.url
       from public.incidents i join public.change_events c
         on c.workspace_id = i.workspace_id and c.project_id = i.project_id
         and ${isAround("c", ...changeRange)}
       where i.workspace_id = $1 and i.id = $2
       order by ${momentOf("c", ...changeRange)} desc, c.id desc limit ${MAX_CHANGES + 1}`,
      [workspaceId, id],
    ),
  ]);
  // Chosen by the moment, shown by the app's own time. Sorting keeps the order of equal times.
  const byTime = (a: { occurred_at: Date }, b: { occurred_at: Date }) => a.occurred_at.getTime() - b.occurred_at.getTime();
  const before = logs.rows.filter((row) => !row.after);
  const after = logs.rows.filter((row) => row.after);
  return {
    logs: {
      items: [...before.slice(-MAX_LOGS), ...after.slice(0, MAX_LOGS)].sort(byTime).map((row) => ({
        id: row.id, at: row.occurred_at.toISOString(), level: row.level, message: row.message, messageCut: row.cut,
      })),
      truncated: before.length > MAX_LOGS || after.length > MAX_LOGS,
    },
    changes: {
      items: changes.rows.slice(0, MAX_CHANGES).sort((a, b) => byTime(b, a)).map(({ occurred_at, ...change }) => ({
        ...change, at: occurred_at.toISOString(),
      })),
      truncated: changes.rows.length > MAX_CHANGES,
    },
  };
}
