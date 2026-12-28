import "server-only";
import { Command, type BaseCheckpointSaver } from "@langchain/langgraph";
import { ChatError, chatModel, type ChatModel, type Timing } from "@/server/ai/chat";
import { pool } from "@/server/db/privileged";
import { isAround } from "@/server/incidents/around";
import { currentResultSql } from "@/server/runs/current";
import { COMPONENTS } from "@/server/demo-shop/vocabulary";
import { describeRule } from "@/server/intake/intake";
import { aiRefusal, type AiRefusal } from "./ai-use";
import type { Emit } from "./events";
import type { Exchange, Known } from "./context";
import type { Finding } from "./findings";
import { investigationGraph, startState, type AgentState } from "./graph";
import { addUsage, NO_USAGE } from "./limits";
import type { Brief } from "./prompts";
import { questionGraph, startQuestion, type QuestionState } from "./question-graph";
import { postgresStore, type Progress, type Store, type Write } from "./store";
import { CHANGE_MINUTES, LOG_MINUTES, TOOLS, type Toolbox, type ToolName, type ToolScope } from "./tools";

const MAX_SERVICES = 50;
/** Of earlier questions that a new one is told about. */
const MAX_EXCHANGES = 20;

/** The run cannot start, or cannot go on. */
export class AgentError extends Error {
  override name = "AgentError";
  constructor(readonly code: AiRefusal) {
    super(`The run cannot go on: ${code}`);
  }
}

export type InvestigateOptions = {
  /** Both from the server's own records. They decide everything that the agent can read. */
  workspaceId: string;
  runId: string;
  checkpointer: BaseCheckpointSaver;
  /** Both must fail when this server may no longer advance the run. */
  write: Write;
  emit: Emit;
  /** Asked before each step. */
  shouldStop?: () => boolean | Promise<boolean>;
  /** Ends a request to the model early. The step then counts as not done. */
  signal?: AbortSignal;
  simulateFailure?: ToolName;
  /** For tests. */
  model?: ChatModel;
  tools?: Toolbox;
  timing?: Timing;
};

/**
 * `stopped` means that the run can continue later from the last finished step, and `waiting` that it can do so once a
 * person has decided about its proposal.
 */
export type Advanced = Progress & { status: "finished" | "stopped" | "waiting" };

export const threadId = (workspaceId: string, runId: string) => `ws:${workspaceId}/run:${runId}`;

type Input = AgentState | QuestionState;
/** What this file needs of either graph. */
type Graph = {
  getState(config: object): Promise<{ values: unknown; tasks: readonly { interrupts?: readonly unknown[] }[] }>;
  invoke(input: Input | Command | null, config: object): Promise<unknown>;
};

/**
 * Starts or continues one investigation or question, one saved step at a time. Safe to call again at any moment; a finished run does
 * nothing more. Fails with a ChatError when the provider gave up, or with an AgentError. The evidence is kept either way.
 * It never touches the run's status, segment or lease.
 */
export async function investigate(options: InvestigateOptions): Promise<Advanced> {
  const { workspaceId, runId, checkpointer, write, shouldStop, signal } = options;
  const run = await loadRun(workspaceId, runId);
  const store = postgresStore({ id: runId, workspaceId, investigationId: run.investigationId, kind: run.kind }, write);
  // The input and the saved state belong to the same graph, because a run never changes its kind.
  const graph = (run.question === null ? investigationGraph : questionGraph)({
    scope: run.scope, incident: { number: run.brief.number, title: run.brief.title }, store, tools: options.tools ?? TOOLS, model: options.model ?? chatModel(), emit: options.emit,
    signal, simulateFailure: options.simulateFailure, timing: options.timing,
    async requireAi() {
      const refusal = await aiRefusal(run.scope);
      if (refusal) throw new AgentError(refusal);
    },
  }, checkpointer) as Graph;
  const config = { configurable: { thread_id: threadId(workspaceId, runId) }, durability: "sync" as const };

  // Without a checkpoint, continuing with null fails (docs/spikes/runtime.md).
  let input: Input | Command | null = (await checkpointer.getTuple(config)) ? null : await firstState(run, runId, store);
  let now: Progress = { usage: NO_USAGE, partial: false, notices: [] };
  while (true) {
    if (input === null) {
      const saved = await graph.getState(config);
      const state = saved.values as Partial<Input>;
      // Empty when a server stopped after the input was saved, but before the graph took it over.
      if (state.usage) {
        now = progressOf(state as Input);
        await store.saveProgress(now);
      }
      // Not `next`: that is empty too when a server stopped after a step was saved, but before the state that follows it.
      if (saved.tasks.length === 0) return { status: "finished", ...now };
      // Paused by await_approval. It still counts as a task, so without this the loop would ask it for ever.
      if (saved.tasks.some((task) => task.interrupts?.length)) {
        const decision = (await store.proposal())?.status;
        if (decision !== "approved" && decision !== "denied") return { status: "waiting", ...now };
        // Only wakes the step. What was decided is read from the database.
        input = new Command({ resume: true });
      }
    }
    if (signal?.aborted || (await shouldStop?.())) return { status: "stopped", ...now };
    try {
      // One step at a time. LangGraph would otherwise go on to the next step by itself.
      await graph.invoke(input, { ...config, interruptAfter: "*" });
    } catch (error) {
      if (signal?.aborted) return { status: "stopped", ...now };
      if (error instanceof ChatError) {
        // The run has ended, so the estimate for the limit does not matter any more.
        await store.saveProgress({ ...now, usage: addUsage(now.usage, error, 0, null) });
      }
      throw error;
    }
    input = null;
  }
}

const progressOf = ({ usage, partial, notices }: Input): Progress => ({ usage, partial, notices });

type Run = {
  investigationId: string; kind: "initial" | "follow_up";
  /** Null for an investigation. */
  question: string | null;
  scope: ToolScope; brief: Omit<Brief, "services">; demo: boolean;
};

async function loadRun(workspaceId: string, runId: string): Promise<Run> {
  const { rows } = await pool().query(
    `select r.kind, r.question, r.investigation_id, i.id as incident_id, i.project_id, i.number, i.title, i.service, i.severity,
            i.opened_at, i.error_threshold, i.window_minutes, p.kind as project_kind
     from public.runs r
     join public.investigations v on v.id = r.investigation_id and v.workspace_id = r.workspace_id
     join public.incidents i on i.id = v.incident_id and i.workspace_id = r.workspace_id
     join public.projects p on p.id = i.project_id and p.workspace_id = r.workspace_id
     where r.workspace_id = $1 and r.id = $2`,
    [workspaceId, runId],
  );
  const row = rows[0];
  if (!row) throw new AgentError("run_not_found");
  return {
    investigationId: row.investigation_id, kind: row.kind, question: row.question,
    scope: { workspaceId, projectId: row.project_id, incidentId: row.incident_id, openedAt: row.opened_at },
    brief: {
      number: row.number, title: row.title, service: row.service, severity: row.severity,
      openedAt: row.opened_at.toISOString(), rule: describeRule(row.error_threshold, row.window_minutes),
    },
    demo: row.project_kind === "demo",
  };
}

async function firstState({ investigationId, question, scope, brief, demo }: Run, runId: string, store: Store): Promise<Input> {
  const around = (row: string, { before, after }: typeof LOG_MINUTES) =>
    isAround(row, `$3::timestamptz - interval '${before} minutes'`, `$3::timestamptz + interval '${after} minutes'`);
  const { rows } = await pool().query(
    `with seen as (
       select l.service, l.level in ('error', 'fatal') as error, 1 as log from public.log_events l
       where l.workspace_id = $1 and l.project_id = $2 and ${around("l", LOG_MINUTES)}
       union all
       select c.service, false, 0 from public.change_events c
       where c.workspace_id = $1 and c.project_id = $2 and ${around("c", CHANGE_MINUTES)}
     )
     select service, sum(log)::int as logs, count(*) filter (where error)::int as errors
     from seen group by service order by errors desc, logs desc, service limit ${MAX_SERVICES}`,
    [scope.workspaceId, scope.projectId, scope.openedAt],
  );
  if (question !== null) {
    const earlier = await earlierResults(scope.workspaceId, investigationId, runId);
    return startQuestion({ ...brief, services: rows }, { ...earlier, question }, await store.evidence());
  }
  const components = demo
    ? [...COMPONENTS]
    : [...new Set([brief.service, ...rows.map((row) => row.service as string), "other"])];
  return startState({ ...brief, services: rows }, components);
}

/** The current findings, and the questions that were answered before this one. */
async function earlierResults(workspaceId: string, investigationId: string, runId: string): Promise<Omit<Known, "incident" | "question">> {
  const labelsOf = (relation: string) =>
    `(select coalesce(jsonb_agg(e.label order by e.kind, substr(e.label, 2)::int), '[]') from public.finding_evidence l
      join public.evidence e on e.id = l.evidence_id where l.finding_id = f.id and l.workspace_id = $1 and l.relation = '${relation}')`;
  const { rows: findings } = await pool().query(
    `select f.title, f.component, f.cause_category as "causeCategory", f.qualifier, f.explanation, f.next_check as "nextCheck",
            ${labelsOf("supports")} as supporting, ${labelsOf("contradicts")} as contradicting
     from public.findings f
     where f.workspace_id = $1 and f.run_id = (${currentResultSql("$1", "$2")})
     order by f.position`,
    [workspaceId, investigationId],
  );
  const { rows: exchanges } = await pool().query(
    `select r.question, r.answer,
            (select coalesce(jsonb_agg(e.label order by e.kind, substr(e.label, 2)::int), '[]') from public.answer_evidence l
             join public.evidence e on e.id = l.evidence_id where l.run_id = r.id and l.workspace_id = $1) as labels
     from public.runs r
     where r.workspace_id = $1 and r.investigation_id = $2 and r.id <> $3 and r.answer is not null
     order by r.created_at desc, r.id desc limit ${MAX_EXCHANGES}`,
    [workspaceId, investigationId, runId],
  );
  return { findings: findings as Finding[], exchanges: (exchanges as Exchange[]).reverse() };
}
