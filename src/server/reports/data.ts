import "server-only";
import type { PoolClient } from "pg";
import type { Notice } from "@/server/agent/events";
import { citedIn } from "@/server/agent/findings";
import { APPROVAL_JSON, APPROVAL_TABLES, toApproval, type Approval } from "@/server/approvals/approval";
import { expireProposals } from "@/server/approvals/expiry";
import { pool, transaction } from "@/server/db/privileged";
import { findIncident, isIncidentId, type Incident } from "@/server/incidents/incident";
import { currentResultSql } from "@/server/runs/current";
import type { EvidenceItem, Finding, RunStatus } from "@/server/runs/run";

/** For the page: whether a report can be exported, and the run that could still make it possible. */
export type ReportState = { ready: boolean; activeRunId: string | null };

export type ReportedRun = {
  id: string; status: RunStatus; partial: boolean; notices: Notice[]; createdAt: string; finishedAt: string | null;
};
export type ReportedQuestion = {
  /** Counts from the first question of the investigation. */
  number: number;
  askedAt: string; status: RunStatus; question: string; answer: string | null; citations: string[];
  partial: boolean; notices: Notice[];
};
export type ReportedProposal = Omit<Approval, "ticket"> & { ticket: ReportedTicket | null };
/** As it is now. People can edit it after the approval. */
export type ReportedTicket = { number: number; title: string; /** Its text is not the approved one any more. */ rewritten: boolean };

/** Everything that a report says, from one moment. */
export type ReportData = {
  incident: Incident;
  /** The one with the current findings. */
  run: ReportedRun;
  /** The most likely cause first. */
  findings: Finding[];
  /** What the findings and answers cite, by kind and label. */
  evidence: Omit<EvidenceItem, "id">[];
  /** Of the reported run. Null when it proposed no ticket. */
  proposal: ReportedProposal | null;
  /** Of earlier runs, the newest first: every approved one, and the latest others. */
  earlierProposals: ReportedProposal[];
  /** How many more there are. None of them was approved. */
  earlierLeft: number;
  /** The latest ones, the oldest first. */
  questions: ReportedQuestion[];
  /** The latest investigation, when it is a later one than `run`. It has no findings. */
  later: ReportedRun | null;
};

const MAX_QUESTIONS = 50;
/** Of earlier proposals that were not approved. */
const MAX_EARLIER = 5;

export async function reportState(workspaceId: string, incidentId: string): Promise<ReportState> {
  const { rows: [row] } = await pool().query(
    `select (${currentResultSql("v.workspace_id", "v.id")}) is not null as ready,
       (select r.id from public.runs r where r.workspace_id = v.workspace_id and r.investigation_id = v.id
          and r.kind = 'initial' and r.status in ('queued', 'running')) as active
     from public.investigations v where v.workspace_id = $1 and v.incident_id = $2`, [workspaceId, incidentId]);
  return { ready: row?.ready ?? false, activeRunId: row?.active ?? null };
}

/** "unknown" when the incident does not exist or belongs to another workspace; the two must look the same to the caller. */
export async function loadReport(workspaceId: string, incidentId: string): Promise<ReportData | "unknown" | "not_ready"> {
  if (!isIncidentId(incidentId)) return "unknown";
  await expireProposals(workspaceId);
  return transaction(async (db) => {
    // Every query below sees the data as it was at the first one.
    await db.query("set transaction isolation level repeatable read, read only");
    // Nobody is "You" in a file that is passed on.
    const incident = await findIncident({ workspaceId, userId: "" }, incidentId, db);
    if (!incident) return "unknown";
    const { rows: runs } = await db.query(
      `select r.id, r.investigation_id, r.status, r.partial, r.notices, r.created_at, r.finished_at,
         r.id = (${currentResultSql("v.workspace_id", "v.id")}) as current
       from public.investigations v join public.runs r on r.workspace_id = v.workspace_id and r.investigation_id = v.id
       where v.workspace_id = $1 and v.incident_id = $2 and r.kind = 'initial'
       order by r.created_at desc, r.id desc`, [workspaceId, incidentId]);
    const run = runs.find(({ current }) => current);
    if (!run) return "not_ready";
    const investigation = [workspaceId, run.investigation_id];
    const findings = await findingsOf(db, workspaceId, run.id);
    const questions = await questionsOf(db, investigation);
    const { own, earlier, left } = await proposalsOf(db, investigation, run.id);
    return {
      incident, findings, questions, run: toRun(run), proposal: own, earlierProposals: earlier, earlierLeft: left,
      evidence: await evidenceOf(db, investigation, findings, questions),
      later: runs[0] === run ? null : toRun(runs[0]),
    };
  });
}

const time = (value: Date | string | null) => value && new Date(value).toISOString();

const toRun = (row: Record<string, unknown>): ReportedRun => ({
  id: row.id as string, status: row.status as RunStatus, partial: row.partial as boolean, notices: row.notices as Notice[],
  createdAt: time(row.created_at as Date)!, finishedAt: time(row.finished_at as Date | null),
});

async function findingsOf(db: PoolClient, workspaceId: string, runId: string): Promise<Finding[]> {
  const { rows } = await db.query(
    `select f.id, f.position, f.title, f.component, f.cause_category as "causeCategory", f.qualifier, f.explanation, f.next_check as "nextCheck",
       (select coalesce(jsonb_agg(jsonb_build_object('evidenceId', e.id, 'label', e.label, 'relation', l.relation)
            order by l.relation desc, e.kind, substr(e.label, 2)::int), '[]')
        from public.finding_evidence l join public.evidence e on e.id = l.evidence_id
        where l.finding_id = f.id and l.workspace_id = $1) as citations
     from public.findings f where f.workspace_id = $1 and f.run_id = $2 order by f.position`, [workspaceId, runId]);
  return rows;
}

async function questionsOf(db: PoolClient, investigation: string[]): Promise<ReportedQuestion[]> {
  const { rows } = await db.query(
    `select r.created_at, r.status, r.question, r.answer, r.partial, r.notices,
       row_number() over (order by r.created_at, r.id)::int as number,
       (select coalesce(jsonb_agg(e.label order by e.kind, substr(e.label, 2)::int), '[]')
        from public.answer_evidence l join public.evidence e on e.id = l.evidence_id
        where l.workspace_id = $1 and l.run_id = r.id) as citations
     from public.runs r where r.workspace_id = $1 and r.investigation_id = $2 and r.kind = 'follow_up'
     order by r.created_at desc, r.id desc limit ${MAX_QUESTIONS}`, investigation);
  return rows.reverse().map(({ created_at, ...row }) => ({ ...row, askedAt: time(created_at) }));
}

async function proposalsOf(db: PoolClient, investigation: string[], runId: string) {
  const { rows } = await db.query(
    `select * from (
       select ${APPROVAL_JSON} as approval, t.title as ticket_title, t.body <> a.body as rewritten, a.created_at, a.id,
         a.run_id = $3 as own, a.status = 'approved' as approved,
         row_number() over (partition by a.run_id = $3, a.status = 'approved' order by a.created_at desc, a.id desc) as place,
         (count(*) filter (where a.run_id <> $3 and a.status <> 'approved') over ())::int as others
       from ${APPROVAL_TABLES} left join public.tickets t on t.workspace_id = a.workspace_id and t.approval_id = a.id
       where a.workspace_id = $1 and a.investigation_id = $2) p
     where own or approved or place <= ${MAX_EARLIER} order by created_at desc, id desc`, [...investigation, runId]);
  const all = rows.map(({ approval, ticket_title, rewritten }): ReportedProposal => {
    const { ticket, ...rest } = toApproval(approval);
    return { ...rest, ticket: ticket && { number: ticket.number, title: ticket_title, rewritten } };
  });
  return {
    own: all.find((one) => one.runId === runId) ?? null, earlier: all.filter((one) => one.runId !== runId),
    left: Math.max(0, (rows[0]?.others ?? 0) - MAX_EARLIER),
  };
}

/** Cited as such, or named in a text, such as [L3]. */
async function evidenceOf(db: PoolClient, investigation: string[], findings: Finding[], questions: ReportedQuestion[]) {
  const labels = [
    ...findings.flatMap((one) => [...one.citations.map(({ label }) => label), ...namedIn(one)]),
    ...questions.flatMap(({ citations, answer }) => [...citations, ...citedIn(answer ?? "")]),
  ];
  const { rows } = await db.query(
    `select label, kind, locator, snapshot, occurred_at from public.evidence
     where workspace_id = $1 and investigation_id = $2 and label = any ($3) order by kind, substr(label, 2)::int`, [...investigation, labels]);
  return rows.map(({ occurred_at, ...row }): ReportData["evidence"][number] => ({ ...row, occurredAt: time(occurred_at) }));
}

/** The labels in the text of a finding. */
export const namedIn = ({ title, explanation, nextCheck }: Finding) => citedIn(`${title} ${explanation} ${nextCheck}`);
