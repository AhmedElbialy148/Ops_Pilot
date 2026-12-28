import "server-only";
import { z } from "zod";
import { expireProposals } from "@/server/approvals/expiry";
import { pool } from "@/server/db/privileged";
import { parse } from "@/server/http/validate";
import { maskText } from "@/server/intake/mask";
import type { Run, RunStatus } from "@/server/runs/run";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const STATUSES = [
  "queued", "running", "waiting_approval", "completed", "failed", "cancelled",
] as const satisfies readonly RunStatus[];

type Position = { createdAt: string; id: string };

/** Microseconds, as Postgres stores them. Milliseconds would skip or repeat runs that were added together. */
const position = z.tuple([z.iso.datetime({ precision: 6 }).startsWith("2"), z.guid()]);

export const encodeCursor = ({ createdAt, id }: Position) => Buffer.from(JSON.stringify([createdAt, id])).toString("base64url");

/** For every list that is ordered by `created_at` and `id`. */
export const cursor = z.string().max(200).transform((value, context): Position => {
  try {
    const [createdAt, id] = position.parse(JSON.parse(Buffer.from(value, "base64url").toString()));
    return { createdAt, id };
  } catch {
    context.addIssue({ code: "custom", message: "This is not a position in the list." });
    return z.NEVER;
  }
});

export const pageLimit = z.string().regex(/^\d{1,3}$/, "Use a whole number.").transform(Number)
  .pipe(z.number().min(1).max(MAX_LIMIT)).default(DEFAULT_LIMIT);

const querySchema = z.strictObject({
  status: z.enum(STATUSES).optional(),
  limit: pageLimit,
  cursor: cursor.optional(),
});

export type RunItem = Pick<Run, "id" | "status" | "createdAt" | "startedAt" | "finishedAt" | "usage"> & {
  incident: { id: string; number: number; title: string };
  /** What was asked, with secrets masked. Null for an investigation. */
  question: string | null;
};

export type RunList = {
  items: RunItem[];
  /** Send it back as `cursor` for the next, older runs. Null on the last page. */
  nextCursor: string | null;
};

/** What toItem() needs, from RUN_TABLES. */
export const RUN_COLUMNS = `r.id, r.status, r.created_at, r.started_at, r.finished_at, r.model_calls, r.input_tokens,
  r.output_tokens, r.calls_without_usage, r.question, i.id as incident_id, i.number, i.title`;
export const RUN_TABLES = `public.runs r
  join public.investigations v on v.id = r.investigation_id and v.workspace_id = r.workspace_id
  join public.incidents i on i.id = v.incident_id and i.workspace_id = r.workspace_id`;

type Row = {
  id: string; status: RunStatus; created_at: Date; started_at: Date | null; finished_at: Date | null; model_calls: number;
  input_tokens: number | null; output_tokens: number | null; calls_without_usage: number; question: string | null;
  incident_id: string; number: number; title: string;
};

export const toItem = (row: Row): RunItem => ({
  id: row.id,
  status: row.status,
  createdAt: row.created_at.toISOString(),
  startedAt: row.started_at?.toISOString() ?? null,
  finishedAt: row.finished_at?.toISOString() ?? null,
  incident: { id: row.incident_id, number: row.number, title: row.title },
  // Masked when it was saved too, like everything else in a trace.
  question: row.question === null ? null : maskText(row.question),
  usage: {
    modelCalls: row.model_calls, inputTokens: row.input_tokens, outputTokens: row.output_tokens,
    complete: row.calls_without_usage === 0,
  },
});

/** Newest first. `input` holds the raw query parameters: status, limit and cursor. */
export async function listRuns(workspaceId: string, input: unknown): Promise<RunList> {
  const { status, limit, cursor: after } = parse(querySchema, input);
  await expireProposals(workspaceId);
  const values: unknown[] = [workspaceId];
  const where = ["r.workspace_id = $1"];
  const param = (value: unknown) => `$${values.push(value)}`;
  if (status) where.push(`r.status = ${param(status)}`);
  if (after) where.push(`(r.created_at, r.id) < (${param(after.createdAt)}::timestamptz, ${param(after.id)}::uuid)`);

  // One more than asked for, to know whether there is a next page.
  const { rows } = await pool().query(
    `select ${RUN_COLUMNS}, to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as exact
     from ${RUN_TABLES} where ${where.join(" and ")}
     order by r.created_at desc, r.id desc limit ${param(limit + 1)}`,
    values,
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(toItem),
    nextCursor: rows.length > limit ? encodeCursor({ createdAt: last.exact, id: last.id }) : null,
  };
}
