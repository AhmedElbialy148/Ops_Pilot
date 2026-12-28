import "server-only";
import { pool } from "@/server/db/privileged";
import type { ToolScope } from "./tools";

export type AiRefusal = "run_not_found" | "ai_not_allowed" | "guest_runs_disabled";

/**
 * Why a run may not use the AI provider right now, or null when it may. The one place that decides this while a run is
 * going on. The graph asks before every step that sends something to the provider, so a switch that is turned off also
 * stops runs that have started. Starting a run has checks of its own, in startRun() and askQuestion().
 */
export async function aiRefusal({ workspaceId, projectId }: Pick<ToolScope, "workspaceId" | "projectId">): Promise<AiRefusal | null> {
  const { rows: [project] } = await pool().query(
    `select p.kind, p.ai_allowed,
            exists (select 1 from public.memberships m where m.workspace_id = p.workspace_id and m.role = 'guest') as of_guest
     from public.projects p where p.workspace_id = $1 and p.id = $2`, [workspaceId, projectId]);
  if (!project) return "run_not_found";
  if (project.kind !== "demo" && !project.ai_allowed) return "ai_not_allowed";
  if (project.of_guest && process.env.GUEST_RUNS_ENABLED !== "on") return "guest_runs_disabled";
  return null;
}
