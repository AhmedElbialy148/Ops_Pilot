import "server-only";
import { z } from "zod";
import { pool } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import type { EvidenceItem } from "@/server/runs/run";

/** One saved copy, and the run that collected it. */
export type SavedEvidence = EvidenceItem & { runId: string };

export const evidenceNotFound = () => new ProblemError("not_found", "Evidence not found.");

/** Null when it does not exist or belongs to another workspace; the two must look the same to the caller. */
export async function findEvidence(workspaceId: string, id: string): Promise<SavedEvidence | null> {
  if (!z.guid().safeParse(id).success) return null;
  const { rows: [row] } = await pool().query(
    `select id, run_id, label, kind, locator, snapshot, occurred_at from public.evidence
     where workspace_id = $1 and id = $2`, [workspaceId, id]);
  if (!row) return null;
  const { run_id, occurred_at, ...item } = row;
  return { ...item, runId: run_id, occurredAt: occurred_at?.toISOString() ?? null };
}
