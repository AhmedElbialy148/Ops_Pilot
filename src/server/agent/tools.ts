import "server-only";
import { z } from "zod";
import { canEmbed, EmbeddingError, embedQuery } from "@/server/ai/embeddings";
import type { JsonSchema } from "@/server/ai/chat";
import { pool } from "@/server/db/privileged";
import { RECORDED_EXAMPLE } from "@/server/evidence/recorded";
import { isAround, momentOf } from "@/server/incidents/around";
import { maskText } from "@/server/intake/mask";
import { findPassages } from "@/server/knowledge/search";
import type { NewEvidence } from "./store";
import { clean } from "./text";

/** What a tool may read. Fixed by the server for the whole run; nothing the model writes ends up in here. */
export type ToolScope = {
  workspaceId: string;
  projectId: string;
  incidentId: string;
  openedAt: Date;
};

export type ToolResult = { summary: string; items: NewEvidence[] };

/** Reads, and returns copies. Never writes. */
export type Tool = {
  description: string;
  arguments: z.ZodType;
  /** `input` was checked with `arguments`. */
  run(scope: ToolScope, input: never): Promise<ToolResult>;
};

const LOGS = 40;
const CHANGES = 20;
const PASSAGES = 4;
const INCIDENTS = 10;
const MAX_LOG = 800;
const MAX_PASSAGE = 2_000;
/** For all items of one call together. */
const MAX_RESULT = 12_000;

/** Around the opening of the incident. */
export const LOG_MINUTES = { before: 60, after: 30 };
export const CHANGE_MINUTES = { before: 24 * 60, after: 30 };

const LEVELS = ["debug", "info", "warn", "error", "fatal"] as const;

const text = (max: number) => z.string().trim().min(1).max(max).refine((value) => !value.includes("\0"));
const service = text(100).optional().describe("Exact name of one service. Leave it out to search every service.");

function tool<Schema extends z.ZodType>(
  description: string,
  schema: Schema,
  run: (scope: ToolScope, input: z.infer<Schema>) => Promise<ToolResult>,
): Tool {
  return { description, arguments: schema, run };
}

const minutes = (from: Date, count: number) => new Date(from.getTime() + count * 60_000);

export const TOOLS = {
  search_logs: tool(
    `Logs from ${LOG_MINUTES.before} minutes before the incident opened to ${LOG_MINUTES.after} minutes after it. ` +
      `Returns at most ${LOGS}, those closest to the opening. Without arguments it covers every service and level: ` +
      "start like that, because healthy services and info logs often hold the decisive fact. The times are those of each app. " +
      "Logs whose time is far from the opening are included when they arrived close to it: that app's clock is wrong, or its logs came late.",
    z.strictObject({
      service,
      minimum_level: z.enum(LEVELS).optional().describe("Leaves out less serious logs."),
      text: text(200).optional().describe("Exact words that the message contains."),
      minutes_before: z.int().min(1).max(LOG_MINUTES.before).optional()
        .describe("How far to look back from the opening."),
    }),
    async ({ workspaceId, projectId, openedAt }, input) => {
      const { rows } = await pool().query(
        `select l.id, l.service, l.level, left(l.message, ${MAX_LOG + 1}) as message, l.attributes, l.occurred_at
         from public.log_events l
         where l.workspace_id = $1 and l.project_id = $2 and ${isAround("l", "$3", "$4")}
           -- Of the moment, which goes by the full window. Otherwise a whole batch would match by its arrival.
           and ${momentOf("l", "$3", "$4")} >= $9
           and ($5::text is null or l.service = $5) and l.level = any ($6)
           and ($7::text is null or strpos(lower(l.message || ' ' || l.attributes::text), lower($7)) > 0)
         order by abs(extract(epoch from ${momentOf("l", "$3", "$4")} - $8::timestamptz)), l.id limit ${LOGS + 1}`,
        [workspaceId, projectId, minutes(openedAt, -LOG_MINUTES.before),
          minutes(openedAt, LOG_MINUTES.after), input.service ?? null, LEVELS.slice(LEVELS.indexOf(input.minimum_level ?? "debug")),
          input.text ?? null, openedAt, minutes(openedAt, -(input.minutes_before ?? LOG_MINUTES.before))],
      );
      const items = rows.map((row): NewEvidence => ({
        kind: "log",
        source: `log:${row.id}`,
        locator: `${row.service} / ${row.level}`,
        snapshot: Object.keys(row.attributes).length ? `${row.message} ${JSON.stringify(row.attributes)}` : row.message,
        at: row.occurred_at.toISOString(),
      }));
      return bounded(items, LOGS, MAX_LOG, "log", "Search again with a service, level or text to see others.");
    },
  ),

  list_changes: tool(
    "Deployments, settings changes and migrations of every service, from 24 hours before the incident opened to " +
      `${CHANGE_MINUTES.after} minutes after it. Returns at most ${CHANGES}, the newest.`,
    z.strictObject({ service }),
    async ({ workspaceId, projectId, openedAt }, input) => {
      const { rows } = await pool().query(
        `select c.id, c.service, c.kind, c.reference, c.summary, c.occurred_at from public.change_events c
         where c.workspace_id = $1 and c.project_id = $2 and ${isAround("c", "$3", "$4")}
           and ($5::text is null or c.service = $5)
         order by ${momentOf("c", "$3", "$4")} desc, c.id desc limit ${CHANGES + 1}`,
        [workspaceId, projectId, minutes(openedAt, -CHANGE_MINUTES.before), minutes(openedAt, CHANGE_MINUTES.after),
          input.service ?? null],
      );
      const items = rows.map((row): NewEvidence => ({
        kind: "change",
        source: `change:${row.id}`,
        locator: `${row.service} / ${row.kind} / ${row.reference}`,
        snapshot: row.summary,
        at: row.occurred_at.toISOString(),
      }));
      return bounded(items, CHANGES, MAX_LOG, "change", "Search again with a service to see others.");
    },
  ),

  search_runbooks: tool(
    `Passages from runbooks and reports of past incidents. Returns at most ${PASSAGES}, the best match first. ` +
      "They explain how such failures are examined. They say nothing about what happened this time.",
    z.strictObject({ query: text(200).describe("The symptom in a few words, such as an error message.") }),
    async ({ workspaceId }, { query }) => {
      const found = await findPassages(workspaceId, query, await meaningOf(query));
      const items = found.slice(0, PASSAGES).map((passage): NewEvidence => ({
        kind: "passage",
        source: `passage:${passage.id}`,
        locator: `${passage.title} / ${passage.location}`,
        snapshot: passage.text,
        at: null,
      }));
      return bounded(items, PASSAGES, MAX_PASSAGE, "passage", "");
    },
  ),

  find_earlier_incidents: tool(
    `Earlier incidents of this project, with the cause that was found, if any. Returns at most ${INCIDENTS}, the newest.`,
    z.strictObject({ service }),
    async ({ workspaceId, projectId, incidentId, openedAt }, input) => {
      const { rows } = await pool().query(
        `select i.id, i.number, i.title, i.service, i.severity, i.status, i.opened_at, i.resolved_at, i.closed_at,
                f.title as finding, f.component, f.cause_category
         from public.incidents i left join lateral (
           select f.title, f.component, f.cause_category
           from public.investigations v join public.findings f on f.investigation_id = v.id and f.workspace_id = v.workspace_id
           where v.workspace_id = i.workspace_id and v.incident_id = i.id
           order by f.created_at desc, f.position limit 1) f on true
         where i.workspace_id = $1 and i.project_id = $2 and i.id <> $3 and i.opened_at <= $4
           and ($5::text is null or i.service = $5)
           -- The recorded example did not happen in this shop.
           and not exists (
             select 1 from public.investigations v join public.runs r on r.investigation_id = v.id and r.workspace_id = v.workspace_id
             where v.workspace_id = i.workspace_id and v.incident_id = i.id and r.notices @> $6)
         order by i.opened_at desc, i.id desc limit ${INCIDENTS + 1}`,
        [workspaceId, projectId, incidentId, openedAt, input.service ?? null, JSON.stringify([{ code: RECORDED_EXAMPLE }])],
      );
      const items = rows.map((row): NewEvidence => {
        const ended = row.resolved_at ?? row.closed_at;
        return {
          kind: "incident",
          source: `incident:${row.id}`,
          locator: `${row.service} / incident ${row.number}`,
          snapshot: [
            `${row.title}. Severity ${row.severity}, status ${row.status}${ended ? `, ended ${ended.toISOString()}` : ""}.`,
            row.finding ? `Suspected cause: ${row.finding} (${row.component}, ${row.cause_category}).` : "No cause recorded.",
          ].join(" "),
          at: row.opened_at.toISOString(),
        };
      });
      return bounded(items, INCIDENTS, MAX_LOG, "earlier incident", "Search again with a service to see others.");
    },
  ),
} satisfies Record<string, Tool>;

export type ToolName = keyof typeof TOOLS;
export type Toolbox = Record<ToolName, Tool>;
export const TOOL_NAMES = Object.keys(TOOLS) as ToolName[];

export const describeTool = (tools: Toolbox, name: ToolName) => ({
  name,
  description: tools[name].description,
  parameters: z.toJSONSchema(tools[name].arguments) as JsonSchema,
});

/** Null when only words can be compared. Unlike the search page, this does not count towards a guest's searches. */
async function meaningOf(query: string): Promise<number[] | null> {
  if (!canEmbed()) return null;
  try {
    return await embedQuery(query);
  } catch (error) {
    if (!(error instanceof EmbeddingError)) throw error;
    return null;
  }
}

/** `items` has the most useful first, and one more than `max` when there are others. Dated items come back in order of time. */
function bounded(items: NewEvidence[], max: number, maxLength: number, noun: string, hint: string): ToolResult {
  const kept: NewEvidence[] = [];
  let size = 0;
  for (const item of items.slice(0, max)) {
    const copy = {
      ...item,
      locator: clean(maskText(item.locator), 300),
      // Masked again: only logs and changes were masked when they arrived.
      snapshot: clean(maskText(item.snapshot), maxLength),
    };
    size += copy.locator.length + copy.snapshot.length;
    if (size > MAX_RESULT) break;
    kept.push(copy);
  }
  const more = kept.length < items.length;
  if (kept.every((item) => item.at)) kept.sort((a, b) => a.at!.localeCompare(b.at!));
  const count = `${kept.length} ${noun}${kept.length === 1 ? "" : "s"}`;
  if (kept.length === 0) return { items: kept, summary: `No matching ${noun}s.` };
  return { items: kept, summary: more && hint ? `${count}, and there are more. ${hint}` : `${count}.` };
}
