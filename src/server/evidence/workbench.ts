import "server-only";
import { hasConsent } from "@/server/ai/provider";
import { expireProposals } from "@/server/approvals/expiry";
import type { Session } from "@/server/auth/session";
import { pool } from "@/server/db/privileged";
import type { ProblemCode } from "@/server/http/problem";
import { currentResult } from "@/server/runs/current";
import { describeFailure } from "@/server/runs/failures";
import { runsLeft } from "@/server/runs/limits";
import { findRun, latestRun, toSummary, type EvidenceItem, type Run, type RunSummary } from "@/server/runs/run";
import { RECORDED_EXAMPLE } from "./recorded";

/** One stored progress event, as the run's event stream sends it. */
export type RunEvent = { seq: number; type: string; data: Record<string, unknown> };

/** What the screen needs of a run that has ended or paused. The text of the evidence is loaded when it is opened. */
export type RunResult = Pick<Run, "status" | "partial" | "notices" | "failure" | "findings" | "answer" | "proposal"> & {
  evidence: Omit<EvidenceItem, "snapshot">[];
};

/** Why an investigation cannot start, with the codes that start-run answers with. */
export type Blocked = Extract<
  ProblemCode, "state_conflict" | "ai_not_allowed" | "guest_runs_disabled" | "run_limit_reached" | "daily_limit_reached">;

export type LoadedRun = RunSummary & {
  events: RunEvent[];
  /** Null while the run is active. */
  result: RunResult | null;
  /** What was decided about, while an active run finishes after the decision. */
  decided?: RunResult | null;
};
/** The events are there only while the question is active. */
export type LoadedQuestion = LoadedRun & { question: string };

/** The run that holds the current findings (see currentResultSql). */
export type EarlierResult = Pick<RunSummary, "id" | "createdAt"> & { result: RunResult };

export type Workbench = {
  /** The latest investigation of the incident. */
  run: LoadedRun | null;
  /** The current findings, when they are not from `run` but from one before it. */
  earlier: EarlierResult | null;
  blocked: Blocked | null;
  questions: {
    /** Findings were saved, or an investigation was completed without any. */
    ready: boolean;
    /** The latest ones, the oldest first. */
    asked: LoadedQuestion[];
    /** Older ones that are not in `asked`. */
    older: number;
    /** Why no question can be asked. Unlike an investigation, a question is possible when the incident is closed. */
    blocked: Exclude<Blocked, "state_conflict"> | null;
  };
  /** Null for the owner, who has no limit. */
  runsLeft: number | null;
  /** Simulated failures work only in the demo shop. */
  demo: boolean;
  /** The incident with the recorded example, if this workspace has one. */
  exampleId: string | null;
};

const MAX_QUESTIONS = 50;

/** Everything that the investigation panel of an incident starts from. */
export async function workbench(viewer: Pick<Session, "workspaceId" | "userId" | "role" | "runsUsed">, incidentId: string): Promise<Workbench> {
  const { workspaceId, userId } = viewer;
  await expireProposals(workspaceId);
  const [{ rows: [about] }, latest] = await Promise.all([
    pool().query(
      `select i.status, p.kind, p.ai_allowed, p.ai_consent_provider,
         (select v.incident_id from public.runs r
          join public.investigations v on v.id = r.investigation_id and v.workspace_id = r.workspace_id
          where r.workspace_id = $1 and r.notices @> $3 limit 1) as example_id
       from public.incidents i join public.projects p on p.id = i.project_id and p.workspace_id = i.workspace_id
       where i.workspace_id = $1 and i.id = $2`,
      [workspaceId, incidentId, JSON.stringify([{ code: RECORDED_EXAMPLE }])]),
    latestRun(workspaceId, incidentId),
  ]);
  const run = latest && await withProgress(workspaceId, latest, userId);
  const current = run && !run.result?.findings.length ? await currentResult(workspaceId, run.investigationId) : null;
  const left = runsLeft(viewer.role, viewer.runsUsed);
  // In the order in which startRun() and askQuestion() refuse. The limit of the day is known only when a run is started.
  const blocked = about.kind !== "demo" && !hasConsent(about) ? "ai_not_allowed"
    : left !== null && process.env.GUEST_RUNS_ENABLED !== "on" ? "guest_runs_disabled"
    : left === 0 ? "run_limit_reached"
    : null;
  return {
    run,
    // An active run can have saved its findings already. They are shown when it ends.
    earlier: current && current.id !== run!.id ? { id: current.id, createdAt: current.createdAt, result: resultOf(current) } : null,
    blocked: about.status === "closed" ? "state_conflict" : blocked,
    questions: { ...(await questionsOf(workspaceId, latest?.investigationId ?? null)), blocked },
    runsLeft: left,
    demo: about.kind === "demo",
    exampleId: about.example_id,
  };
}

async function withProgress(workspaceId: string, latest: RunSummary, userId: string): Promise<LoadedRun> {
  const [run, { rows: events }] = await Promise.all([
    findRun(workspaceId, latest.id, userId),
    pool().query("select seq, type, data from public.run_events where workspace_id = $1 and run_id = $2 order by seq",
      [workspaceId, latest.id]),
  ]);
  const active = !run || run.status === "queued" || run.status === "running";
  return {
    ...latest, events: events as RunEvent[], result: active ? null : resultOf(run),
    decided: active && run?.proposal?.decision ? resultOf(run) : null,
  };
}

/** One request for all of them, however many there are. */
async function questionsOf(workspaceId: string, investigationId: string | null): Promise<Omit<Workbench["questions"], "blocked">> {
  if (!investigationId) return { ready: false, asked: [], older: 0 };
  const [{ rows: [{ ready }] }, { rows }] = await Promise.all([
    pool().query(
      `select exists (select 1 from public.findings where workspace_id = $1 and investigation_id = $2)
           or exists (select 1 from public.runs where workspace_id = $1 and investigation_id = $2
                        and kind = 'initial' and status = 'completed') as ready`, [workspaceId, investigationId]),
    pool().query(
      `select r.id, v.incident_id, r.investigation_id, r.kind, r.status, r.created_at, r.question, r.answer, r.partial,
         r.notices, r.failure, count(*) over ()::int as total,
         (select coalesce(jsonb_agg(jsonb_build_object(
              'id', e.id, 'label', e.label, 'kind', e.kind, 'locator', e.locator, 'occurredAt', e.occurred_at)
              order by e.kind, substr(e.label, 2)::int), '[]')
          from public.answer_evidence l join public.evidence e on e.id = l.evidence_id
          where l.workspace_id = $1 and l.run_id = r.id) as cited,
         case when r.status in ('queued', 'running') then
           (select coalesce(jsonb_agg(jsonb_build_object('seq', e.seq, 'type', e.type, 'data', e.data) order by e.seq), '[]')
            from public.run_events e where e.workspace_id = $1 and e.run_id = r.id) end as events
       from public.runs r join public.investigations v on v.id = r.investigation_id and v.workspace_id = r.workspace_id
       where r.workspace_id = $1 and r.investigation_id = $2 and r.kind = 'follow_up'
       order by r.created_at desc, r.id desc limit ${MAX_QUESTIONS}`, [workspaceId, investigationId]),
  ]);
  const asked = rows.reverse().map((row): LoadedQuestion => ({
    ...toSummary(row),
    question: row.question,
    events: row.events ?? [],
    result: row.events ? null : {
      status: row.status, partial: row.partial, notices: row.notices, failure: describeFailure(row.failure), findings: [], proposal: null,
      answer: row.answer === null ? null
        : { text: row.answer, citations: (row.cited as Cited[]).map(({ id, label }) => ({ evidenceId: id, label })) },
      evidence: (row.cited as Cited[]).map((item) => ({ ...item, occurredAt: item.occurredAt && new Date(item.occurredAt).toISOString() })),
    },
  }));
  return { ready, asked, older: (rows[0]?.total ?? 0) - rows.length };
}
type Cited = RunResult["evidence"][number];

function resultOf({ status, partial, notices, failure, findings, answer, proposal, evidence }: Run): RunResult {
  return {
    status, partial, notices, failure, findings, answer, proposal,
    evidence: evidence.map(({ id, label, kind, locator, occurredAt }) => ({ id, label, kind, locator, occurredAt })),
  };
}
