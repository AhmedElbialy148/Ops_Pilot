import "server-only";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { RECORDED_EXAMPLE } from "@/server/evidence/recorded";
import sample from "../../../content/sample-investigation.json";

const TITLE = "Recorded example: errors in the checkout service";
const NOTICE = {
  code: RECORDED_EXAMPLE,
  message: `A real AI investigation of a made-up failure, saved on ${formatDay(sample.recordedOn)}. It used none of your runs.`,
};
/**
 * Long enough ago that the error rule does not count its logs, and that searches for logs and changes around a new incident
 * do not reach them. A search for earlier incidents reaches any age, so find_earlier_incidents leaves the example out.
 */
const OPENED = "3 days";
const CLOSED_AFTER_MS = 38 * 60_000;
/** Belongs to nobody, so the timeline does not say that the guest or OpsPilot closed the incident. */
const FORMER_MEMBER = "00000000-0000-0000-0000-000000000000";

/**
 * Adds a closed incident with a finished investigation, recorded with scripts/record-sample.mjs, to a new demo
 * workspace. One request to the database and none to an AI provider. Call it in the transaction that creates the workspace.
 */
export async function addRecordedExample(db: Pick<PoolClient, "query">, workspaceId: string): Promise<void> {
  const evidenceIds = new Map(sample.evidence.map(({ label }) => [label, randomUUID() as string]));
  const findingIds = new Map(sample.findings.map(({ position }) => [`finding:${position}`, randomUUID() as string]));
  const idsOf = (labels: string[]) => labels.map((label) => evidenceIds.get(label)!);
  const rows = {
    logs: sample.logs,
    changes: sample.changes,
    timeline: [
      { seq: 1, kind: "opened", at: 0, details: sample.incident.opened, actor: null },
      { seq: 2, kind: "status_changed", at: sample.run.createdAt, details: { from: "open", to: "investigating" }, actor: FORMER_MEMBER },
      { seq: 3, kind: "status_changed", at: CLOSED_AFTER_MS, details: { from: "investigating", to: "closed" }, actor: FORMER_MEMBER },
    ],
    events: sample.events.map(({ data, ...event }, index) => ({
      ...event,
      seq: index + 1,
      data: {
        ...data,
        ...("evidence" in event && { evidenceIds: idsOf(event.evidence ?? []) }),
        ...(findingIds.has(event.key) && { id: findingIds.get(event.key) }),
      },
    })),
    calls: sample.toolCalls.map(({ evidence, ...call }) => ({ ...call, evidenceIds: idsOf(evidence) })),
    evidence: sample.evidence.map((item) => ({ ...item, id: evidenceIds.get(item.label) })),
    findings: sample.findings.map((finding) => ({ ...finding, id: findingIds.get(`finding:${finding.position}`) })),
    cites: sample.findings.flatMap(({ position, cites }) =>
      Object.entries(cites).map(([label, relation]) => ({
        finding: findingIds.get(`finding:${position}`), evidence: evidenceIds.get(label), relation,
      }))),
  };
  const { incident, run } = sample;
  await db.query(
    // Foreign keys are checked at the end of the statement, so the order of the parts does not matter.
    `with place as (
       select p.workspace_id, p.id as project_id, now() - interval '${OPENED}' as opened, $2::jsonb as rows,
              $3::uuid as incident_id, $4::uuid as investigation_id, $5::uuid as run_id
       from public.projects p where p.workspace_id = $1 and p.kind = 'demo'
     ), logs as (
       insert into public.log_events (workspace_id, project_id, service, level, message, attributes, occurred_at, received_at)
       select workspace_id, project_id, service, level, message, attributes, opened + at * interval '1 ms', opened
       from place, jsonb_to_recordset(rows -> 'logs') as x (at int, service text, level text, message text, attributes jsonb)
       returning 'log' as kind, id::text, service || ' / ' || level as locator, occurred_at
     ), changes as (
       insert into public.change_events (workspace_id, project_id, service, kind, reference, summary, occurred_at, received_at)
       select workspace_id, project_id, service, kind, reference, summary, opened + at * interval '1 ms', opened
       from place, jsonb_to_recordset(rows -> 'changes') as x (at int, service text, kind text, reference text, summary text)
       returning 'change' as kind, id::text, service || ' / ' || kind || ' / ' || reference as locator, occurred_at
     ), copied as (
       select * from logs union all select * from changes
     ), incident as (
       insert into public.incidents (id, workspace_id, project_id, number, service, fingerprint, severity, title, status,
         error_threshold, window_minutes, opened_at, closed_at)
       select incident_id, workspace_id, project_id, 1, $6, 'repeated_errors:' || $6, $7, $8, 'closed', $9, $10, opened,
              opened + ${CLOSED_AFTER_MS} * interval '1 ms' from place
     ), timeline as (
       insert into public.incident_events (workspace_id, incident_id, seq, kind, details, actor_id, created_at)
       select workspace_id, incident_id, seq, kind, details, actor, opened + at * interval '1 ms'
       from place, jsonb_to_recordset(rows -> 'timeline') as x (seq int, kind text, at int, details jsonb, actor uuid)
     ), investigation as (
       insert into public.investigations (id, workspace_id, incident_id, created_at)
       select investigation_id, workspace_id, incident_id, opened + $11 * interval '1 ms' from place
     ), run as (
       insert into public.runs (id, workspace_id, investigation_id, kind, status, segment, partial, notices, model_calls,
         input_tokens, output_tokens, calls_without_usage, created_at, started_at, progress_at, finished_at)
       select run_id, workspace_id, investigation_id, 'initial', 'completed', 1, $14, $15, $16, $17, $18, $19,
              opened + $11 * interval '1 ms', opened + $12 * interval '1 ms', opened + $13 * interval '1 ms',
              opened + $13 * interval '1 ms' from place
     ), events as (
       insert into public.run_events (run_id, seq, workspace_id, event_key, type, data, created_at)
       select run_id, seq, workspace_id, key, type, data, opened + at * interval '1 ms'
       from place, jsonb_to_recordset(rows -> 'events') as x (seq int, key text, type text, data jsonb, at int)
     ), calls as (
       insert into public.tool_calls (workspace_id, run_id, call_key, attempt, tool, arguments, status, summary, duration_ms,
         evidence_ids, created_at)
       select workspace_id, run_id, "callKey", attempt, tool, arguments, status, summary, "durationMs", "evidenceIds",
              opened + at * interval '1 ms'
       from place, jsonb_to_recordset(rows -> 'calls') as x ("callKey" text, attempt int, tool text, arguments jsonb,
         status text, summary text, "durationMs" int, "evidenceIds" uuid[], at int)
     ), evidence as (
       insert into public.evidence (id, workspace_id, investigation_id, run_id, label, kind, source, locator, snapshot,
         occurred_at, created_at)
       -- The real rows, so that a question which finds them again uses these labels. A passage that the library no longer
       -- has in these words cannot be found again.
       select id, workspace_id, investigation_id, run_id, label, kind,
              coalesce(kind || ':' || case kind
                when 'passage' then (
                  select p.id::text from public.passages p
                  where p.workspace_id is null and p.document_title || ' / ' || p.locator = x.locator and p.body = x.snapshot limit 1)
                else (select c.id from copied c where c.kind = x.kind and c.locator = x.locator
                        and c.occurred_at = opened + at * interval '1 ms') end, 'example:' || label),
              locator, snapshot, opened + at * interval '1 ms', opened + $13 * interval '1 ms'
       from place, jsonb_to_recordset(rows -> 'evidence') as x (id uuid, label text, kind text, locator text, snapshot text, at int)
     ), findings as (
       insert into public.findings (id, workspace_id, investigation_id, run_id, position, title, component, cause_category,
         qualifier, explanation, next_check, created_at)
       select id, workspace_id, investigation_id, run_id, position, title, component, "causeCategory", qualifier,
              explanation, "nextCheck", opened + $13 * interval '1 ms'
       from place, jsonb_to_recordset(rows -> 'findings') as x (id uuid, position int, title text, component text,
         "causeCategory" text, qualifier text, explanation text, "nextCheck" text)
     )
     insert into public.finding_evidence (workspace_id, investigation_id, finding_id, evidence_id, relation)
     select workspace_id, investigation_id, finding, evidence, relation
     from place, jsonb_to_recordset(rows -> 'cites') as x (finding uuid, evidence uuid, relation text)`,
    [
      workspaceId, JSON.stringify(rows), randomUUID(), randomUUID(), randomUUID(),
      incident.service, incident.severity, TITLE, incident.errorThreshold, incident.windowMinutes,
      run.createdAt, run.startedAt, run.finishedAt, run.partial, JSON.stringify([NOTICE, ...run.notices]),
      run.modelCalls, run.inputTokens, run.outputTokens, run.callsWithoutUsage,
    ],
  );
}

function formatDay(day: string): string {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(day));
}
