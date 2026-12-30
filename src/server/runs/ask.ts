import "server-only";
import { z } from "zod";
import { AI_OFF, hasConsent } from "@/server/ai/provider";
import type { Session } from "@/server/auth/session";
import { transaction } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { parse } from "@/server/http/validate";
import { maskText } from "@/server/intake/mask";
import { countGuestRun, runsLeft } from "./limits";
import { isRunId, runNotFound, summarySql, toSummary } from "./run";
import type { StartedRun } from "./start";
import { MAX_QUESTION } from "./vocabulary";

const askSchema = z.strictObject({
  question: z.string("Enter a question.").trim().min(1, "Enter a question.")
    .max(MAX_QUESTION, `Use at most ${MAX_QUESTION.toLocaleString("en-US")} characters.`)
    .refine((text) => !text.includes("\0"), "This text contains a character that cannot be saved."),
});

/** With the question as it was stored: secrets in it are masked. */
export type AskedQuestion = StartedRun & { question: string };

/**
 * Adds a question about a saved investigation as a run of its own, and counts it. The incident may be closed. Like a run
 * from startRun(), it waits until a server takes it with advanceRun().
 */
export async function askQuestion(
  viewer: Pick<Session, "workspaceId" | "role">, investigationId: string, input: unknown,
): Promise<AskedQuestion> {
  if (!isRunId(investigationId)) throw runNotFound();
  const question = maskText(parse(askSchema, input).question);
  const { workspaceId } = viewer;

  return transaction(async (db) => {
    // As in startRun(): this puts the starts of a workspace in a row, so that no check below can be passed twice.
    const { rows: [workspace] } = await db.query(
      `select runs_used, coalesce(expires_at <= clock_timestamp(), false) as expired
       from public.workspaces where id = $1 for no key update`, [workspaceId]);
    if (!workspace || workspace.expired) throw new ProblemError("workspace_expired", "This demo has ended. Start a new one.");
    const { rows: [found] } = await db.query(
      `select p.kind, p.ai_allowed, p.ai_consent_provider,
              exists (select 1 from public.findings f where f.workspace_id = $1 and f.investigation_id = v.id)
                or exists (select 1 from public.runs r where r.workspace_id = $1 and r.investigation_id = v.id
                             and r.kind = 'initial' and r.status = 'completed') as ready
       from public.investigations v
       join public.incidents i on i.id = v.incident_id and i.workspace_id = v.workspace_id
       join public.projects p on p.id = i.project_id and p.workspace_id = i.workspace_id
       where v.workspace_id = $1 and v.id = $2 for key share of v`, [workspaceId, investigationId]);
    if (!found) throw runNotFound();
    if (!found.ready) throw new ProblemError("state_conflict", "You can ask questions once the investigation has saved its findings.");

    const { rows: [active] } = await db.query(
      `${summarySql("public.runs")} where r.workspace_id = $1 and r.investigation_id = $2 and r.kind = 'follow_up'
         and r.status in ('queued', 'running', 'waiting_approval')`, [workspaceId, investigationId]);
    if (active) {
      throw new ProblemError("state_conflict", "Another question is being answered. Wait until it has ended.", { current: toSummary(active) });
    }
    if (found.kind !== "demo" && !hasConsent(found)) throw new ProblemError("ai_not_allowed", AI_OFF);

    if (viewer.role !== "owner") await countGuestRun(db, workspaceId, workspace.runs_used);
    const { rows: [added] } = await db.query(
      `with r as (
         insert into public.runs (workspace_id, investigation_id, kind, question) values ($1, $2, 'follow_up', $3) returning *)
       ${summarySql("r")}`, [workspaceId, investigationId, question]);
    return { ...toSummary(added), question, runsLeft: runsLeft(viewer.role, workspace.runs_used + 1) };
  });
}
