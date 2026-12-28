import "server-only";
import { z } from "zod";
import { pool } from "@/server/db/privileged";
import { parse } from "@/server/http/validate";
import { projectSql, SEVERITIES, STATUSES, type ProjectRef, type Severity, type Status } from "./vocabulary";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

type Position = { openedAt: string; id: string };

/** Microseconds, as Postgres stores them. Milliseconds would skip or repeat incidents that opened together. */
const position = z.tuple([z.iso.datetime({ precision: 6 }).startsWith("2"), z.guid()]);

const encodeCursor = ({ openedAt, id }: Position) => Buffer.from(JSON.stringify([openedAt, id])).toString("base64url");

const cursor = z.string().max(200).transform((value, context): Position => {
  try {
    const [openedAt, id] = position.parse(JSON.parse(Buffer.from(value, "base64url").toString()));
    return { openedAt, id };
  } catch {
    context.addIssue({ code: "custom", message: "This is not a position in the list." });
    return z.NEVER;
  }
});

const querySchema = z.strictObject({
  service: z.string().min(1).max(100).refine((name) => !name.includes("\0"), "This is not a service name.").optional(),
  severity: z.enum(SEVERITIES).optional(),
  status: z.enum(STATUSES).optional(),
  project: z.guid("This is not a project.").optional(),
  limit: z.string().regex(/^\d{1,3}$/, "Use a whole number.").transform(Number)
    .pipe(z.number().min(1).max(MAX_LIMIT)).default(DEFAULT_LIMIT),
  cursor: cursor.optional(),
});

export type QueueItem = {
  id: string;
  number: number;
  title: string;
  service: string;
  severity: Severity;
  status: Status;
  openedAt: string;
  project: ProjectRef;
};

export type Queue = {
  items: QueueItem[];
  /** Send it back as `cursor` for the next, older incidents. Null on the last page. */
  nextCursor: string | null;
};

/** What toItem() needs, from ITEM_TABLES. */
export const ITEM_COLUMNS = `i.id, i.number, i.title, i.service, i.severity, i.status, i.opened_at,
  ${projectSql("p")} as project`;
export const ITEM_TABLES = "public.incidents i join public.projects p on p.workspace_id = i.workspace_id and p.id = i.project_id";

type ItemRow = Omit<QueueItem, "openedAt"> & { opened_at: Date };

export const toItem = ({ id, number, title, service, severity, status, opened_at, project }: ItemRow): QueueItem => ({
  id, number, title, service, severity, status, openedAt: opened_at.toISOString(), project,
});

/** Newest first. `input` holds the raw query parameters: service, severity, status, project, limit and cursor. */
export async function listIncidents(workspaceId: string, input: unknown): Promise<Queue> {
  const { service, severity, status, project, limit, cursor: after } = parse(querySchema, input);
  const values: unknown[] = [workspaceId];
  const where = ["i.workspace_id = $1"];
  const param = (value: unknown) => `$${values.push(value)}`;
  if (service) where.push(`i.service = ${param(service)}`);
  if (severity) where.push(`i.severity = ${param(severity)}`);
  if (status) where.push(`i.status = ${param(status)}`);
  if (project) where.push(`i.project_id = ${param(project)}`);
  if (after) where.push(`(i.opened_at, i.id) < (${param(after.openedAt)}::timestamptz, ${param(after.id)}::uuid)`);

  // One more than asked for, to know whether there is a next page.
  const { rows } = await pool().query(
    `select ${ITEM_COLUMNS}, to_char(i.opened_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as exact
     from ${ITEM_TABLES} where ${where.join(" and ")}
     order by i.opened_at desc, i.id desc limit ${param(limit + 1)}`,
    values,
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(toItem),
    nextCursor: rows.length > limit ? encodeCursor({ openedAt: last.exact, id: last.id }) : null,
  };
}

/** The apps of the workspace, for the filter. */
export async function incidentProjects(workspaceId: string): Promise<ProjectRef[]> {
  const { rows } = await pool().query(
    "select id, name, kind from public.projects where workspace_id = $1 order by kind = 'demo', lower(name), id", [workspaceId]);
  return rows;
}

/** Every service that has had an incident, for the filter. */
export async function incidentServices(workspaceId: string): Promise<string[]> {
  const { rows } = await pool().query(
    "select distinct service from public.incidents where workspace_id = $1 order by service",
    [workspaceId],
  );
  return rows.map((row) => row.service);
}
