import "server-only";
import { z } from "zod";
import type { Session } from "@/server/auth/session";
import { transaction } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { parse } from "@/server/http/validate";
import { maskText } from "@/server/intake/mask";
import { addStatusEvent, isGone, type RunRef } from "@/server/runs/lease";
import { approvalNotFound, findApproval, type Approval } from "./approval";
import { expireProposals } from "./expiry";
import { MAX_REASON, MIN_REASON } from "./vocabulary";

const decideSchema = z.strictObject({
  decision: z.enum(["approve", "deny"]),
  reason: z.string().trim()
    .min(MIN_REASON, `Use at least ${MIN_REASON} characters.`).max(MAX_REASON, `Use at most ${MAX_REASON} characters.`)
    .refine((text) => !text.includes("\0"), "This text contains a character that cannot be saved.").optional(),
  /** Of the text that the person saw. */
  payloadHash: z.string().max(100),
});

export type Decided = { id: string; status: "approved" | "denied"; decidedAt: string; reason: string | null };

/** The proposal is saved, but its run has not paused for the decision. `run` is for advanceRun(), should its server have stopped. */
export class NotPaused extends ProblemError {
  constructor(current: Approval, readonly run: RunRef) {
    super("state_conflict", "The investigation is not ready for a decision yet. Try again in a moment.", { current });
  }
}

/**
 * Saves a person's decision about the text they saw, once, and lets the run go on. The ticket is not created here: that is
 * a step of the run, which reads this decision. `run` is for advanceRun().
 */
export async function decide(
  viewer: Pick<Session, "workspaceId" | "userId">, id: string, input: unknown,
): Promise<{ decided: Decided; run: RunRef }> {
  if (!z.guid().safeParse(id).success) throw approvalNotFound();
  const { workspaceId, userId } = viewer;
  const { decision, payloadHash, ...given } = parse(decideSchema, input);
  if (decision === "deny" && given.reason === undefined) {
    const message = "Give a reason for denying.";
    throw new ProblemError("validation", message, { errors: [{ field: "reason", message }] });
  }
  const reason = given.reason === undefined ? null : maskText(given.reason);
  // In transactions of its own, because a refusal below undoes everything.
  await expireProposals(workspaceId);

  return transaction(async (db) => {
    const { rows: [found] } = await db.query("select run_id from public.approvals where workspace_id = $1 and id = $2", [workspaceId, id]);
    if (!found) throw approvalNotFound();
    const runId: string = found.run_id;
    // Before the approval: see the lock order in the approvals migration. Cancelling the run waits here too.
    const { rows: [run] } = await db.query("select status from private.lock_run($1)", [runId]);

    const { rows: [saved] } = await db.query(
      `update public.approvals a set status = $4, reason = $5, decided_by = $6, decided_at = clock_timestamp()
       from public.runs r
       where a.workspace_id = $1 and a.id = $2 and a.payload_hash = $3 and a.status = 'pending' and a.expires_at > clock_timestamp()
         and r.id = a.run_id and r.workspace_id = a.workspace_id and r.status = 'waiting_approval'
       returning a.status, a.decided_at`,
      [workspaceId, id, payloadHash, decision === "approve" ? "approved" : "denied", reason, userId]);
    if (!saved) throw await refusal();

    await db.query("insert into public.audit_events (workspace_id, actor_id, action, subject_id) values ($1, $2, $3, $4)",
      [workspaceId, userId, `approval_${saved.status}`, id]);
    // Without a lease, so that any server can go on.
    await db.query(
      "update public.runs set status = 'running', lease_until = null, progress_at = clock_timestamp() where workspace_id = $1 and id = $2",
      [workspaceId, runId]);
    await addStatusEvent(db, runId, "running", "decided");
    return {
      decided: { id, status: saved.status, decidedAt: saved.decided_at.toISOString(), reason },
      run: { workspaceId, runId },
    };

    async function refusal() {
      const current = (await findApproval(viewer, id, db))!;
      const { rows: [{ late }] } = await db.query(
        "select expires_at <= clock_timestamp() as late from public.approvals where workspace_id = $1 and id = $2", [workspaceId, id]);
      const refuse = (code: ConstructorParameters<typeof ProblemError>[0], detail: string) => new ProblemError(code, detail, { current });
      if (current.status === "approved" || current.status === "denied") return refuse("already_decided", `Already ${current.status}.`);
      if (current.status === "cancelled") {
        return refuse("state_conflict", run.status === "cancelled" ? "This investigation was cancelled." : "This investigation has ended.");
      }
      if (current.status === "expired" || late) return refuse("approval_expired", "This request has expired.");
      if (current.payloadHash !== payloadHash) return refuse("payload_changed", "The proposal changed. Review it again.");
      return new NotPaused(current, { workspaceId, runId });
    }
  }).catch((error) => {
    throw isGone(error) ? approvalNotFound() : error;
  });
}
