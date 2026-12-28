import "server-only";
import { pool } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { readJson } from "@/server/http/validate";
import { hashKey, keyFrom } from "@/server/projects/key";
import { storeBatch, type Sender } from "./intake";
import { MAX_CHANGES, MAX_LOGS } from "./schema";

const REQUESTS_PER_MINUTE = 60;
const LIMITS = {
  logs: { bytes: 1024 * 1024, words: `Send at most ${MAX_LOGS} logs and 1 MB per request.` },
  changes: { bytes: 256 * 1024, words: `Send at most ${MAX_CHANGES} changes and 256 KB per request.` },
};
/** One wrong setting can make every log of a batch invalid. */
const MAX_ERRORS = 20;
/** Postgres: the project was deleted between finding it and counting the request. */
const NO_SUCH_PARENT = "23503";

/** The same for every kind of wrong key, so that the reply does not say which keys existed. */
const invalidKey = () => new ProblemError("invalid_key", "The project key is not valid.");

/** What a connected app may know. Never whether an incident opened: its key can write but not read. */
export type Receipt = { accepted: number; duplicate: boolean };

/** Stores a batch from a connected app. Only the key identifies the app: cookies play no part. */
export async function receiveBatch(request: Request, only: Sender["only"]): Promise<Receipt> {
  // The key and the rate come before the body, so that a stranger or a flood costs little.
  const { projectId, keyHash } = await admit(request.headers);
  if (!/^application\/json\s*(?:;|$)/i.test(request.headers.get("content-type") ?? "")) {
    throw new ProblemError("bad_request", "Send JSON, with the header Content-Type: application/json.");
  }
  const limit = LIMITS[only];
  try {
    const { accepted, duplicate } = await storeBatch(pool(), projectId, await readJson(request, limit.bytes), { only, keyHash });
    return { accepted, duplicate };
  } catch (error) {
    if (!(error instanceof ProblemError)) throw error;
    if (error.code === "too_large") throw new ProblemError("too_large", limit.words);
    // The key was replaced or revoked, or the project deleted, while the body was read.
    if (error.code === "not_found") throw invalidKey();
    if (error.code === "validation") throw explained(error);
    if (error.code === "daily_limit_reached" || error.code === "storage_full") {
      await pool().query("update public.intake_minutes set refused_at = clock_timestamp(), refusal = $2 where project_id = $1",
        [projectId, error.code === "storage_full" ? "space" : "day"]);
    }
    throw error;
  }
}

async function admit(headers: Headers): Promise<{ projectId: string; keyHash: string }> {
  const key = keyFrom(headers);
  if (!key) throw invalidKey();
  const keyHash = hashKey(key);
  const { rows: [found] } = await pool().query("select project, wait from private.admit_request($1, $2)", [keyHash, REQUESTS_PER_MINUTE])
    .catch((error: { code?: unknown }) => {
      throw error.code === NO_SUCH_PARENT ? invalidKey() : error;
    });
  if (!found) throw invalidKey();
  if (found.wait !== null) {
    throw new ProblemError("rate_limited",
      `Send at most ${REQUESTS_PER_MINUTE} requests a minute. Try again in ${found.wait} ${found.wait === 1 ? "second" : "seconds"}.`,
      { retryAfterSeconds: found.wait });
  }
  return { projectId: found.project, keyHash };
}

/** Whoever reads this has a terminal, not a form with highlighted fields. */
function explained({ detail, extra }: ProblemError): ProblemError {
  const [first] = extra.errors ?? [];
  return new ProblemError("validation", first ? `${first.field || "The body"}: ${first.message}` : detail,
    { errors: extra.errors?.slice(0, MAX_ERRORS) });
}
