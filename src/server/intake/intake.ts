import "server-only";
import type { PoolClient } from "pg";
import { ProblemError } from "@/server/http/problem";
import { parse } from "@/server/http/validate";
import { maskJson, maskText } from "./mask";
import { batchSchema, MAX_CHANGES, MAX_LOGS } from "./schema";

type Db = Pick<PoolClient, "query">;

/** Raised by private.lock_project() when the project, or its workspace, was deleted. */
const PROJECT_GONE = "P0002";

export type StoredBatch = {
  /** True when this project already sent this batch ID. Nothing was stored. */
  duplicate: boolean;
  accepted: number;
  /** Incidents that this batch opened. Never tell a connected app: its key can write but not read. */
  opened: string[];
};

/**
 * Checks a batch, masks secrets in it, stores it and applies the error rule, all or nothing.
 * The caller decides the project from a verified session or key, never from the batch.
 */
export async function storeBatch(db: Db, projectId: string, input: unknown): Promise<StoredBatch> {
  refuseTooMany(input, "logs", MAX_LOGS);
  refuseTooMany(input, "changes", MAX_CHANGES);
  const { batchId, logs = [], changes = [] } = parse(batchSchema, input);

  const maskedLogs = logs.map((log) => ({
    ...log,
    message: maskText(log.message),
    attributes: maskJson(log.attributes ?? {}),
  }));
  const maskedChanges = changes.map((change) => ({
    ...change,
    reference: maskText(change.reference),
    summary: maskText(change.summary),
    url: change.url && maskText(change.url),
  }));
  const { rows } = await orGone(
    db.query(
      "select duplicate, stored as accepted, opened from private.store_batch($1, $2, $3::jsonb, $4::jsonb)",
      [projectId, batchId, JSON.stringify(maskedLogs), JSON.stringify(maskedChanges)],
    ),
  );
  return rows[0];
}

/**
 * Locks a project until the transaction ends. Call it before anything that must not overlap a batch, such as every
 * incident status change. The migration that creates private.lock_project() states the full order.
 */
export async function lockProject(db: Db, projectId: string): Promise<void> {
  await orGone(db.query("select private.lock_project($1)", [projectId]));
}

async function orGone<T>(query: Promise<T>): Promise<T> {
  try {
    return await query;
  } catch (error) {
    if ((error as { code?: unknown }).code !== PROJECT_GONE) throw error;
    throw new ProblemError("not_found", "This project no longer exists.");
  }
}

/** Before the full check, so that an oversized batch costs little and gets 413 as the contract says. */
function refuseTooMany(input: unknown, field: "logs" | "changes", max: number) {
  const items = (input as Record<string, unknown> | null)?.[field];
  if (Array.isArray(items) && items.length > max) {
    throw new ProblemError("too_large", `Send at most ${max} ${field} per request.`);
  }
}

/** The error rule in words. */
export function describeRule(errorThreshold: number, windowMinutes: number): string {
  const errors = errorThreshold === 1 ? "1 error" : `${errorThreshold} or more errors`;
  return `${errors} in ${windowMinutes} ${windowMinutes === 1 ? "minute" : "minutes"}`;
}
