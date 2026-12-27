import "server-only";
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { ChatError, chatModel, type ChatModel, type Timing } from "@/server/ai/chat";
import { pool } from "@/server/db/privileged";
import { COMPONENTS } from "@/server/demo-shop/vocabulary";
import { describeRule } from "@/server/intake/intake";
import type { Emit } from "./events";
import { investigationGraph, startState, type AgentState } from "./graph";
import { NO_USAGE } from "./limits";
import type { Brief } from "./prompts";
import { postgresStore, type Progress, type Write } from "./store";
import { CHANGE_MINUTES, LOG_MINUTES, TOOLS, type Toolbox, type ToolName, type ToolScope } from "./tools";

const MAX_SERVICES = 50;

/** The run cannot be started at all. */
export class AgentError extends Error {
  override name = "AgentError";
  constructor(readonly code: "run_not_found" | "ai_not_allowed" | "kind_not_supported") {
    super(`The run cannot start: ${code}`);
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

/** `stopped` means that the run can continue later from the last finished step. */
export type Advanced = Progress & { status: "finished" | "stopped" };

export const threadId = (workspaceId: string, runId: string) => `ws:${workspaceId}/run:${runId}`;

/**
 * Starts or continues one investigation, one saved step at a time. Safe to call again at any moment; a finished run does
 * nothing more. Fails with a ChatError when the provider gave up, or with an AgentError. The evidence is kept either way.
 * It never touches the run's status, segment or lease.
 */
export async function investigate(options: InvestigateOptions): Promise<Advanced> {
  const { workspaceId, runId, checkpointer, write, shouldStop, signal } = options;
  const run = await loadRun(workspaceId, runId);
  const store = postgresStore({ id: runId, workspaceId, investigationId: run.investigationId }, write);
  const graph = investigationGraph({
    scope: run.scope, store, tools: options.tools ?? TOOLS, model: options.model ?? chatModel(), emit: options.emit,
    signal, simulateFailure: options.simulateFailure, timing: options.timing,
  }, checkpointer);
  const config = { configurable: { thread_id: threadId(workspaceId, runId) }, durability: "sync" as const };

  // Without a checkpoint, continuing with null fails (docs/spikes/runtime.md).
  let input = (await checkpointer.getTuple(config)) ? null : await firstState(run);
  let now: Progress = { usage: NO_USAGE, partial: false, notices: [] };
  while (true) {
    if (input === null) {
      const saved = await graph.getState(config);
      const state = saved.values as Partial<AgentState>;
      // Empty when a server stopped after the input was saved, but before the graph took it over.
      if (state.usage) {
        now = progressOf(state as AgentState);
        await store.saveProgress(now);
      }
      // Not `next`: that is empty too when a server stopped after a step was saved, but before the state that follows it.
      if (saved.tasks.length === 0) return { status: "finished", ...now };
    }
    if (signal?.aborted || (await shouldStop?.())) return { status: "stopped", ...now };
    try {
      // One step at a time. LangGraph would otherwise go on to the next step by itself.
      await graph.invoke(input, { ...config, interruptAfter: "*" });
    } catch (error) {
      if (signal?.aborted) return { status: "stopped", ...now };
      if (error instanceof ChatError) {
        await store.saveProgress({ ...now, usage: { ...now.usage, calls: now.usage.calls + error.calls } });
      }
      throw error;
    }
    input = null;
  }
}

const progressOf = ({ usage, partial, notices }: AgentState): Progress => ({ usage, partial, notices });

type Run = { investigationId: string; scope: ToolScope; brief: Omit<Brief, "services">; demo: boolean };

async function loadRun(workspaceId: string, runId: string): Promise<Run> {
  const { rows } = await pool().query(
    `select r.kind, r.investigation_id, i.id as incident_id, i.project_id, i.number, i.title, i.service, i.severity,
            i.opened_at, i.error_threshold, i.window_minutes, p.kind as project_kind, p.ai_allowed
     from public.runs r
     join public.investigations v on v.id = r.investigation_id and v.workspace_id = r.workspace_id
     join public.incidents i on i.id = v.incident_id and i.workspace_id = r.workspace_id
     join public.projects p on p.id = i.project_id and p.workspace_id = r.workspace_id
     where r.workspace_id = $1 and r.id = $2`,
    [workspaceId, runId],
  );
  const row = rows[0];
  if (!row) throw new AgentError("run_not_found");
  if (row.kind !== "initial") throw new AgentError("kind_not_supported");
  const demo = row.project_kind === "demo";
  // Checked again for every part of a run, so that turning AI use off also stops a run that has started.
  if (!demo && !row.ai_allowed) throw new AgentError("ai_not_allowed");
  return {
    investigationId: row.investigation_id,
    scope: { workspaceId, projectId: row.project_id, incidentId: row.incident_id, openedAt: row.opened_at },
    brief: {
      number: row.number, title: row.title, service: row.service, severity: row.severity,
      openedAt: row.opened_at.toISOString(), rule: describeRule(row.error_threshold, row.window_minutes),
    },
    demo,
  };
}

async function firstState({ scope, brief, demo }: Run): Promise<AgentState> {
  const { rows } = await pool().query(
    `with seen as (
       select service, level in ('error', 'fatal') as error, 1 as log from public.log_events
       where workspace_id = $1 and project_id = $2
         and occurred_at between $3::timestamptz - make_interval(mins => ${LOG_MINUTES.before})
                             and $3::timestamptz + make_interval(mins => ${LOG_MINUTES.after})
       union all
       select service, false, 0 from public.change_events
       where workspace_id = $1 and project_id = $2
         and occurred_at between $3::timestamptz - make_interval(mins => ${CHANGE_MINUTES.before})
                             and $3::timestamptz + make_interval(mins => ${CHANGE_MINUTES.after})
     )
     select service, sum(log)::int as logs, count(*) filter (where error)::int as errors
     from seen group by service order by errors desc, logs desc, service limit ${MAX_SERVICES}`,
    [scope.workspaceId, scope.projectId, scope.openedAt],
  );
  const components = demo
    ? [...COMPONENTS]
    : [...new Set([brief.service, ...rows.map((row) => row.service as string), "other"])];
  return startState({ ...brief, services: rows }, components);
}
