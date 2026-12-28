import "server-only";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { Notice } from "@/server/agent/events";
import type { CallStatus, EvidenceKind } from "@/server/agent/store";
import { APPROVAL_JSON, APPROVAL_TABLES, toApproval, type Approval } from "@/server/approvals/approval";
import { pool } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { maskJson, maskText } from "@/server/intake/mask";
import { describeFailure, type Failure } from "./failures";

type Db = Pick<PoolClient, "query">;

export type RunStatus = "queued" | "running" | "waiting_approval" | "completed" | "failed" | "cancelled";

export type RunSummary = {
  id: string;
  incidentId: string;
  investigationId: string;
  kind: "initial" | "follow_up";
  status: RunStatus;
  createdAt: string;
};

export type Finding = {
  id: string;
  /** The most likely cause is 1. */
  position: number;
  title: string;
  component: string;
  causeCategory: string;
  qualifier: "well_supported" | "plausible" | "weak";
  explanation: string;
  nextCheck: string;
  citations: { evidenceId: string; label: string; relation: "supports" | "contradicts" }[];
};

/** The answer to a question. Without citations, the evidence does not cover it. */
export type Answer = { text: string; citations: { evidenceId: string; label: string }[] };

/** Text copied from logs, changes and documents. Show it, never interpret it. */
export type EvidenceItem = {
  id: string; label: string; kind: EvidenceKind; locator: string; snapshot: string; occurredAt: string | null;
};

export type ToolCall = {
  id: string;
  tool: string;
  /** Turn and position. The attempts of one call share it. */
  callKey: string;
  attempt: number;
  status: CallStatus;
  /** With secrets masked. */
  arguments: Record<string, unknown>;
  summary: string;
  durationMs: number;
  evidenceIds: string[];
  createdAt: string;
};

export type Run = RunSummary & {
  /** Null for an investigation. */
  question: string | null;
  /** Null for an investigation, and until the question was answered. */
  answer: Answer | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** Evidence may be missing. The notices say why. */
  partial: boolean;
  notices: Notice[];
  failure: Failure | null;
  simulateFailure: "search_logs" | null;
  /** Tokens are null when the provider reported none, and too low while `complete` is false. */
  usage: { modelCalls: number; inputTokens: number | null; outputTokens: number | null; complete: boolean };
  findings: Finding[];
  /** The proposed ticket. Null until there is one, and when the findings did not call for one. */
  proposal: Approval | null;
  /** In the order of collection, by kind. For a question also earlier evidence that it found again or cites. */
  evidence: EvidenceItem[];
  /** In the order in which they happened. */
  toolCalls: ToolCall[];
};

export const runNotFound = () => new ProblemError("not_found", "Investigation not found.");

export const isRunId = (id: string) => z.guid().safeParse(id).success;

/** `runs` is a table or a named query with all columns of public.runs. */
export const summarySql = (runs: string) =>
  `select r.id, v.incident_id, r.investigation_id, r.kind, r.status, r.created_at
   from ${runs} r join public.investigations v on v.id = r.investigation_id and v.workspace_id = r.workspace_id`;

export const toSummary = (row: Record<string, unknown>) => ({
  id: row.id, incidentId: row.incident_id, investigationId: row.investigation_id, kind: row.kind, status: row.status,
  createdAt: (row.created_at as Date).toISOString(),
}) as RunSummary;

async function newest(workspaceId: string, incidentId: string, where: string, db: Db): Promise<RunSummary | null> {
  const { rows } = await db.query(
    `${summarySql("public.runs")} where r.workspace_id = $1 and v.incident_id = $2 and r.kind = 'initial' ${where}
     order by r.created_at desc, r.id desc limit 1`, [workspaceId, incidentId]);
  return rows[0] ? toSummary(rows[0]) : null;
}

export const activeRun = (workspaceId: string, incidentId: string, db: Db) =>
  newest(workspaceId, incidentId, "and r.status in ('queued', 'running', 'waiting_approval')", db);

/** For the incident's page: the investigation to show, finished or not. */
export const latestRun = (workspaceId: string, incidentId: string) => newest(workspaceId, incidentId, "", pool());

/**
 * Null when it does not exist or belongs to another workspace; the two must look the same to the caller. `viewerId` is
 * for the words about who decided.
 */
export async function findRun(workspaceId: string, id: string, viewerId?: string): Promise<Run | null> {
  if (!isRunId(id)) return null;
  // One statement, so that all parts are from the same moment.
  const { rows: [row] } = await pool().query(
    `select s.*, r.question, r.answer, r.started_at, r.finished_at, r.partial, r.notices, r.failure, r.simulate_failure, r.model_calls,
       r.input_tokens, r.output_tokens, r.calls_without_usage,
       (select coalesce(jsonb_agg(jsonb_build_object(
            'id', f.id, 'position', f.position, 'title', f.title, 'component', f.component, 'causeCategory', f.cause_category,
            'qualifier', f.qualifier, 'explanation', f.explanation, 'nextCheck', f.next_check,
            'citations', (select coalesce(jsonb_agg(jsonb_build_object('evidenceId', e.id, 'label', e.label, 'relation', l.relation)
                            order by l.relation desc, e.kind, substr(e.label, 2)::int), '[]')
                          from public.finding_evidence l join public.evidence e on e.id = l.evidence_id
                          where l.finding_id = f.id and l.workspace_id = $1)) order by f.position), '[]')
        from public.findings f where f.workspace_id = $1 and f.run_id = r.id) as findings,
       (select ${APPROVAL_JSON} from ${APPROVAL_TABLES} where a.workspace_id = $1 and a.run_id = r.id) as proposal,
       (select coalesce(jsonb_agg(jsonb_build_object('evidenceId', e.id, 'label', e.label)
            order by e.kind, substr(e.label, 2)::int), '[]')
        from public.answer_evidence l join public.evidence e on e.id = l.evidence_id
        where l.workspace_id = $1 and l.run_id = r.id) as citations,
       (select coalesce(jsonb_agg(jsonb_build_object(
            'id', e.id, 'label', e.label, 'kind', e.kind, 'locator', e.locator, 'snapshot', e.snapshot, 'occurredAt', e.occurred_at)
            order by e.kind, substr(e.label, 2)::int), '[]')
        from public.evidence e where e.workspace_id = $1 and e.investigation_id = r.investigation_id and (e.run_id = r.id
          or e.id in (select l.evidence_id from public.answer_evidence l where l.workspace_id = $1 and l.run_id = r.id)
          or e.id in (select unnest(c.evidence_ids) from public.tool_calls c where c.workspace_id = $1 and c.run_id = r.id))) as evidence,
       (select coalesce(jsonb_agg(jsonb_build_object(
            'id', c.id, 'tool', c.tool, 'callKey', c.call_key, 'attempt', c.attempt, 'status', c.status, 'arguments', c.arguments,
            'summary', c.summary, 'durationMs', c.duration_ms, 'evidenceIds', c.evidence_ids, 'createdAt', c.created_at)
            order by c.created_at, c.call_key, c.attempt), '[]')
        from public.tool_calls c where c.workspace_id = $1 and c.run_id = r.id) as tool_calls
     from (${summarySql("public.runs")} where r.workspace_id = $1 and r.id = $2) s
     join public.runs r on r.id = s.id`,
    [workspaceId, id],
  );
  if (!row) return null;
  const time = (value: Date | string | null) => value && new Date(value).toISOString();
  return {
    ...toSummary(row),
    question: row.question,
    answer: row.answer === null ? null : { text: row.answer, citations: row.citations },
    startedAt: time(row.started_at),
    finishedAt: time(row.finished_at),
    partial: row.partial,
    notices: row.notices,
    failure: describeFailure(row.failure),
    simulateFailure: row.simulate_failure,
    usage: {
      modelCalls: row.model_calls, inputTokens: row.input_tokens, outputTokens: row.output_tokens,
      complete: row.calls_without_usage === 0,
    },
    findings: row.findings,
    proposal: row.proposal && toApproval(row.proposal, viewerId),
    evidence: row.evidence.map((item: EvidenceItem) => ({ ...item, occurredAt: time(item.occurredAt) })),
    // Masked when saved, and again here: the model chose these texts.
    toolCalls: row.tool_calls.map((call: ToolCall) => ({
      ...call, tool: maskText(call.tool), arguments: maskJson(call.arguments), summary: maskText(call.summary),
      createdAt: time(call.createdAt),
    })),
  };
}
