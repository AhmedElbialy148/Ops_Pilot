import "server-only";
import type { PoolClient } from "pg";
import type { z } from "zod";
import { env } from "@/server/db/env";
import { ProblemError } from "@/server/http/problem";
import { parse } from "@/server/http/validate";
import { maskJson, maskText } from "./mask";
import { batchSchema, MAX_CHANGES, MAX_LOGS, senderSchemas } from "./schema";

type Db = Pick<PoolClient, "query">;

/** Raised by private.lock_project() when the project, or its workspace, was deleted. */
const PROJECT_GONE = "P0002";
/** Raised by private.store_batch() at the limits of a connected app. */
const DAY_IS_FULL = "OP001";
const PROJECT_IS_FULL = "OP002";

/** Room for all that one connected app keeps, by the estimate in private.store_batch(). The free database holds 500 MB. */
export const MAX_PROJECT_BYTES = 200 * 1024 * 1024;

/** A connected app. The demo shop has none, and its limits are its own. */
export type Sender = {
  only: "logs" | "changes";
  /** Of the key that came with the request. Nothing is stored if the project has another one by now. */
  keyHash: string;
};

export type StoredBatch = {
  /** True when this project already sent this batch ID. Nothing was stored. */
  duplicate: boolean;
  accepted: number;
  /** Incidents that this batch opened. Never tell a connected app: its key can write but not read. */
  opened: string[];
};

/** Masking can make a name longer than the 100 characters that are stored. */
const maskName = (service: string) => Array.from(maskText(service)).slice(0, 100).join("");

/**
 * Checks a batch, masks secrets in it, stores it and applies the error rule, all or nothing.
 * The caller decides the project from a verified session or key, never from the batch.
 */
export async function storeBatch(db: Db, projectId: string, input: unknown, sender?: Sender): Promise<StoredBatch> {
  refuseTooMany(input, "logs", MAX_LOGS);
  refuseTooMany(input, "changes", MAX_CHANGES);
  const { batchId, logs = [], changes = [] } = parse<z.ZodType<z.output<typeof batchSchema>>>(
    sender ? senderSchemas[sender.only] : batchSchema, input);

  const maskedLogs = logs.map((log) => ({
    ...log,
    service: maskName(log.service),
    message: maskText(log.message),
    attributes: maskJson(log.attributes ?? {}),
  }));
  const maskedChanges = changes.map((change) => ({
    ...change,
    service: maskName(change.service),
    reference: maskText(change.reference),
    summary: maskText(change.summary),
    url: change.url && maskText(change.url),
  }));
  const { rows } = await orGone(
    db.query(
      "select duplicate, stored as accepted, opened from private.store_batch($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7)",
      [projectId, batchId, JSON.stringify(maskedLogs), JSON.stringify(maskedChanges),
        ...(sender ? [sender.keyHash, env.projectLogsPerDay(), MAX_PROJECT_BYTES] : [null, null, null])],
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
    const { code } = error as { code?: unknown };
    if (code === PROJECT_GONE) throw new ProblemError("not_found", "This project no longer exists.");
    if (code === DAY_IS_FULL) {
      const wait = Math.max(1, Math.ceil((new Date().setUTCHours(24, 0, 0, 0) - Date.now()) / 1000));
      throw new ProblemError("daily_limit_reached",
        `This project takes at most ${env.projectLogsPerDay()} logs a day. The day ends at midnight UTC.`, { retryAfterSeconds: wait });
    }
    if (code === PROJECT_IS_FULL) {
      // Expired logs are deleted every hour.
      throw new ProblemError("storage_full", "This project has no room for more logs. Keep them for fewer days, or send less.", { retryAfterSeconds: 3600 });
    }
    throw error;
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
