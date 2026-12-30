import "server-only";
import type { PoolClient } from "pg";
import { z } from "zod";
import { AI_PROVIDER, hasConsent } from "@/server/ai/provider";
import type { Session } from "@/server/auth/session";
import { env } from "@/server/db/env";
import { pool, transaction } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { parse } from "@/server/http/validate";
import { lockProject, MAX_PROJECT_BYTES } from "@/server/intake/intake";
import { createKey } from "./key";
import { RETENTION, THRESHOLD, WINDOW } from "./vocabulary";

/** Always from requireOwner(). */
type Owner = Pick<Session, "workspaceId" | "userId">;

export type Project = {
  id: string;
  name: string;
  kind: "demo" | "real";
  createdAt: string;
  errorThreshold: number;
  windowMinutes: number;
  /** Null for the demo shop, whose logs are kept for a fixed time. */
  logRetentionDays: number | null;
  /** The start of the key only. Null when there is none, so nothing can be received. */
  key: { prefix: string; createdAt: string } | null;
  lastLogAt: string | null;
  /** Since midnight UTC. */
  today: { logs: number; errors: number; changes: number };
  limits: { logsPerDay: number; storedBytes: number; maxBytes: number };
  /** The last time in 24 hours that a limit refused something, and which limit. */
  refused: { at: string; limit: "minute" | "day" | "space" } | null;
  /** Open and investigating. */
  activeIncidents: number;
  /** Whether the owner agreed that data of this app is sent to the AI provider that is used now. The demo shop needs no consent. */
  aiAllowed: boolean;
  /** The owner agreed to another provider, so AI use is off until they agree again. */
  aiAskAgain: boolean;
};

/** The key is in this reply only. It cannot be shown again. */
export type ProjectWithKey = Project & { newKey: string };

const whole = (what: string, { min, max }: { min: number; max: number }) => {
  const words = `${what} must be a whole number from ${min} to ${max}.`;
  return z.number(words).int(words).min(min, words).max(max, words);
};
const name = z.string("Enter a name.").trim().min(1, "Enter a name.").max(100, "Use at most 100 characters.")
  .refine((text) => !/[\p{Cc}\p{Cs}]/u.test(text), "This name contains a character that cannot be saved.");
const rule = { errorThreshold: whole("The number of errors", THRESHOLD), windowMinutes: whole("The minutes", WINDOW) };
const createSchema = z.strictObject({
  name,
  // No default: how long to keep an app's logs is the owner's decision (D-17).
  logRetentionDays: whole("The days", RETENTION),
  errorThreshold: rule.errorThreshold.default(10),
  windowMinutes: rule.windowMinutes.default(5),
});
const updateSchema = z.strictObject({
  name, logRetentionDays: whole("The days", RETENTION), ...rule,
  aiAllowed: z.boolean("AI use is either true or false."),
  /** Which provider the notice named that the owner agreed to. */
  aiProvider: z.string("Name the AI provider."),
}).partial().refine(({ aiAllowed, aiProvider }) => (aiAllowed === true) === (aiProvider !== undefined), {
  path: ["aiProvider"], message: "Name the AI provider when you turn AI use on, and only then.",
});
const deleteSchema = z.strictObject({ name: z.string("Type the project's name.") });

const projectNotFound = () => new ProblemError("not_found", "Project not found.");

const SELECT = `
  select p.id, p.name, p.kind, p.created_at, p.error_threshold, p.window_minutes, p.log_retention_days, p.key_prefix, p.key_created_at,
         p.last_log_at, p.ai_allowed, p.ai_consent_provider, d.logs, d.errors, d.changes, m.refused_at, m.refusal,
         (select coalesce(sum(s.bytes), 0) from public.intake_days s
          where s.project_id = p.id and s.day >= today.day - coalesce(p.log_retention_days, 30))::float8 as stored_bytes,
         (select count(*) from public.incidents i
          where i.workspace_id = p.workspace_id and i.project_id = p.id and i.status in ('open', 'investigating'))::int as active
  from public.projects p
  cross join (select (clock_timestamp() at time zone 'utc')::date as day) today
  left join public.intake_days d on d.project_id = p.id and d.day = today.day
  left join public.intake_minutes m on m.project_id = p.id and m.refused_at > clock_timestamp() - interval '24 hours'
  where p.workspace_id = $1`;

// Column by column, so that the hash of the key can never slip into a reply.
const toProject = (row: Record<string, any> & Parameters<typeof hasConsent>[0]): Project => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  id: row.id,
  name: row.name,
  kind: row.kind,
  createdAt: row.created_at.toISOString(),
  errorThreshold: row.error_threshold,
  windowMinutes: row.window_minutes,
  logRetentionDays: row.log_retention_days,
  key: row.key_prefix && { prefix: row.key_prefix, createdAt: row.key_created_at.toISOString() },
  lastLogAt: row.last_log_at?.toISOString() ?? null,
  today: { logs: row.logs ?? 0, errors: row.errors ?? 0, changes: row.changes ?? 0 },
  limits: { logsPerDay: env.projectLogsPerDay(), storedBytes: row.stored_bytes, maxBytes: MAX_PROJECT_BYTES },
  refused: row.refused_at && { at: row.refused_at.toISOString(), limit: row.refusal },
  activeIncidents: row.active,
  aiAllowed: row.kind === "real" && hasConsent(row),
  aiAskAgain: row.kind === "real" && row.ai_allowed && !hasConsent(row),
});

/** The connected apps by name, and the demo shop last. */
export async function listProjects({ workspaceId }: Pick<Owner, "workspaceId">): Promise<Project[]> {
  const { rows } = await pool().query(`${SELECT} order by p.kind = 'demo', lower(p.name), p.id`, [workspaceId]);
  return rows.map(toProject);
}

const read = async (db: PoolClient, { workspaceId }: Owner, id: string) =>
  toProject((await db.query(`${SELECT} and p.id = $2`, [workspaceId, id])).rows[0]);

const audit = (db: PoolClient, { workspaceId, userId }: Owner, action: string, id: string) =>
  db.query("insert into public.audit_events (workspace_id, actor_id, action, subject_id, created_at) values ($1, $2, $3, $4, clock_timestamp())",
    [workspaceId, userId, action, id]);

export async function createProject(owner: Owner, input: unknown): Promise<ProjectWithKey> {
  const { name, logRetentionDays, errorThreshold, windowMinutes } = parse(createSchema, input);
  const { key, hash, prefix } = createKey();
  return transaction(async (db) => {
    const { rows: [{ id }] } = await orNameTaken(db.query(
      `insert into public.projects (workspace_id, name, kind, log_retention_days, error_threshold, window_minutes, key_hash, key_prefix, key_created_at)
       values ($1, $2, 'real', $3, $4, $5, $6, $7, clock_timestamp()) returning id`,
      [owner.workspaceId, name, logRetentionDays, errorThreshold, windowMinutes, hash, prefix]));
    await audit(db, owner, "project_created", id);
    return { ...(await read(db, owner, id)), newKey: key };
  });
}

/** Changes the name, the rule, the retention or AI use. An incident keeps the rule that opened it. */
export async function updateProject(owner: Owner, id: string, input: unknown): Promise<Project> {
  requireId(id);
  const { aiAllowed, aiProvider, ...change } = parse(updateSchema, input);
  const changes = Object.keys(change).length > 0;
  if (!changes && aiAllowed === undefined) throw new ProblemError("validation", "Send at least one change.");
  return transaction(async (db) => {
    await lock(db, owner, id, (kind) => kind === "real" || (change.name === undefined && change.logRetentionDays === undefined && aiAllowed === undefined)
      || "Only the rule of the demo shop can be changed.");
    if (changes) {
      await orNameTaken(db.query(
        `update public.projects set name = coalesce($3, name), log_retention_days = coalesce($4, log_retention_days),
           error_threshold = coalesce($5, error_threshold), window_minutes = coalesce($6, window_minutes)
         where workspace_id = $1 and id = $2`,
        [owner.workspaceId, id, change.name, change.logRetentionDays, change.errorThreshold, change.windowMinutes]));
      await audit(db, owner, "project_changed", id);
    }
    if (aiAllowed !== undefined) await setAiUse(db, owner, id, aiAllowed ? aiProvider! : null);
    return read(db, owner, id);
  });
}

/** Saves the owner's consent to `provider`, or with null that they took it back. The caller has locked the project. */
async function setAiUse(db: PoolClient, owner: Owner, id: string, provider: string | null) {
  // The owner has read about another provider, so this is no consent to the one that is used now.
  if (provider !== null && provider !== AI_PROVIDER.id) {
    throw new ProblemError("state_conflict", "The AI provider has changed since you opened this page. Reload it and read the notice again.");
  }
  const { rowCount } = await db.query(
    `update public.projects set ai_allowed = $3, ai_consent_provider = $4
     where workspace_id = $1 and id = $2 and (ai_allowed, ai_consent_provider) is distinct from ($3::boolean, $4::text)`,
    [owner.workspaceId, id, provider !== null, provider]);
  if (rowCount) await audit(db, owner, provider === null ? "ai_use_off" : `ai_use_on:${provider}`, id);
}

/** Gives the project a new key. The old one, if there is one, stops working before this returns. */
export async function rotateKey(owner: Owner, id: string): Promise<ProjectWithKey> {
  requireId(id);
  const { key, hash, prefix } = createKey();
  return transaction(async (db) => {
    await lock(db, owner, id, (kind) => kind === "real" || NO_DEMO_KEY);
    await db.query(
      "update public.projects set key_hash = $3, key_prefix = $4, key_created_at = clock_timestamp() where workspace_id = $1 and id = $2",
      [owner.workspaceId, id, hash, prefix]);
    await audit(db, owner, "project_key_created", id);
    return { ...(await read(db, owner, id)), newKey: key };
  });
}

/** Takes the key away, so that the project receives nothing until it gets a new one. */
export async function revokeKey(owner: Owner, id: string): Promise<void> {
  requireId(id);
  await transaction(async (db) => {
    await lock(db, owner, id, (kind) => kind === "real" || NO_DEMO_KEY);
    const { rowCount } = await db.query(
      "update public.projects set key_hash = null, key_prefix = null, key_created_at = null where workspace_id = $1 and id = $2 and key_hash is not null",
      [owner.workspaceId, id]);
    if (rowCount) await audit(db, owner, "project_key_revoked", id);
  });
}

/** A million logs take longer than one statement may run, so they go first, in parts. */
const DELETE_AT_ONCE = 10_000;

/** Deletes a connected app with everything it owns. The person confirms by typing its name. Repeating it is safe. */
export async function deleteProject(owner: Owner, id: string, input: unknown): Promise<void> {
  requireId(id);
  const { name: typed } = parse(deleteSchema, input);
  await transaction(async (db) => {
    const { name } = await lock(db, owner, id, (kind) => kind === "real" || "The demo shop cannot be deleted.");
    if (typed.trim() !== name) {
      const message = "This is not the project's name.";
      throw new ProblemError("validation", message, { errors: [{ field: "name", message }] });
    }
    // Nothing more arrives while the rest is being deleted.
    await db.query("update public.projects set key_hash = null, key_prefix = null, key_created_at = null where workspace_id = $1 and id = $2",
      [owner.workspaceId, id]);
  });
  for (const table of ["log_events", "change_events", "intake_batches"]) {
    let deleted;
    do {
      ({ rows: [{ deleted }] } = await pool().query(
        "select private.delete_older($1, $2, 'infinity', $3) as deleted", [table, id, DELETE_AT_ONCE]));
    } while (deleted === DELETE_AT_ONCE);
  }
  await transaction(async (db) => {
    const { rows: [{ gone }] } = await db.query("select private.delete_project($1, $2) as gone", [owner.workspaceId, id]);
    // False when the same request, sent twice, has already done it.
    if (gone) await audit(db, owner, "project_deleted", id);
  });
}

const NO_DEMO_KEY = "The demo shop has no key. It sends its logs by itself.";

function requireId(id: string) {
  if (!z.guid().safeParse(id).success) throw projectNotFound();
}

/** Locks a project of this workspace as every change of one must, after asking `allowed`, which returns true or the reason why not. */
async function lock(db: PoolClient, { workspaceId }: Owner, id: string, allowed: (kind: Project["kind"]) => true | string): Promise<{ name: string }> {
  const find = () => db.query("select kind, name from public.projects where workspace_id = $1 and id = $2", [workspaceId, id]);
  const { rows: [found] } = await find();
  if (!found) throw projectNotFound();
  const answer = allowed(found.kind);
  if (answer !== true) throw new ProblemError("forbidden", answer);
  await lockProject(db, id);
  // Again: the name could have changed during the wait.
  return (await find()).rows[0];
}

async function orNameTaken<T>(query: Promise<T>): Promise<T> {
  try {
    return await query;
  } catch (error) {
    if ((error as { constraint?: unknown }).constraint !== "projects_workspace_id_name_key") throw error;
    const message = "Another project already has this name.";
    throw new ProblemError("validation", message, { errors: [{ field: "name", message }] });
  }
}
