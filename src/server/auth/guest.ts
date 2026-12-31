import "server-only";
import { adminClient, pool, transaction } from "@/server/db/privileged";
import { describe, ProblemError } from "@/server/http/problem";
import { clientAddress, hashAddress } from "./client-address";
import { isRateLimited, logSignInFailure, saveSession, signInClient, signInUnavailable } from "./credentials";
import { addRecordedExample } from "./guest-seed";

const GUESTS_PER_HOUR = 5;

/** Creates an anonymous user with a private 24-hour workspace, and signs the browser in to it. */
export async function createGuest(headers: Headers): Promise<{ expiresAt: Date }> {
  const address = clientAddress(headers);
  // Counted before the work, so that simultaneous requests cannot pass the limit together.
  const attemptId = await countAttempt(hashAddress(address));
  try {
    return await enterWorkspace(address);
  } catch (error) {
    await cleanUp(() => pool().query("delete from public.guest_creation_attempts where id = $1", [attemptId]));
    throw error;
  }
}

async function enterWorkspace(address: string | null): Promise<{ expiresAt: Date }> {
  const { data, error } = await signInClient(address).auth.signInAnonymously();
  if (error && isRateLimited(error)) {
    throw new ProblemError("rate_limited", "Too many demos were started. Try again in a few minutes.", {
      retryAfterSeconds: 300,
    });
  }
  if (!data.user || !data.session) {
    logSignInFailure("guest", error);
    // A setting of the Supabase project, so trying again does not help.
    if (error?.code === "anonymous_provider_disabled") {
      throw new ProblemError("provider_unavailable", "The demo is turned off right now.");
    }
    throw signInUnavailable();
  }

  const userId = data.user.id;
  try {
    const workspace = await transaction(async (client) => {
      const { rows } = await client.query("select id, expires_at from private.create_workspace($1, 'guest')", [userId]);
      await addRecordedExample(client, rows[0].id);
      return rows[0];
    });
    await saveSession(data.session);
    return { expiresAt: workspace.expires_at };
  } catch (cause) {
    await removeGuest(userId);
    throw cause;
  }
}

/** Returns the attempt's ID, or refuses when the hourly limit is reached. */
async function countAttempt(addressHash: string): Promise<string> {
  // Returned, not thrown, so that deleting old rows is kept when the visitor is refused.
  const { id, waitSeconds } = await transaction(async (client) => {
    // One at a time, so simultaneous requests cannot all count 4 and pass.
    await client.query("select pg_advisory_xact_lock(hashtext('guest_creation_attempts'))");
    await client.query("delete from public.guest_creation_attempts where created_at <= now() - interval '1 hour'");
    const { rows } = await client.query(
      `select count(*)::int as used,
              ceil(extract(epoch from min(created_at) + interval '1 hour' - now()))::int as wait
       from public.guest_creation_attempts where address_hash = $1`,
      [addressHash],
    );
    if (rows[0].used >= GUESTS_PER_HOUR) return { id: "", waitSeconds: Math.max(1, rows[0].wait) };
    const added = await client.query(
      "insert into public.guest_creation_attempts (address_hash) values ($1) returning id",
      [addressHash],
    );
    return { id: added.rows[0].id as string, waitSeconds: 0 };
  });
  if (waitSeconds > 0) {
    const minutes = Math.ceil(waitSeconds / 60);
    throw new ProblemError(
      "rate_limited",
      `You have started ${GUESTS_PER_HOUR} demos in the last hour. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
      { retryAfterSeconds: waitSeconds },
    );
  }
  return id;
}

async function removeGuest(userId: string): Promise<void> {
  await cleanUp(() =>
    pool().query(
      "delete from public.workspaces where id in (select workspace_id from public.memberships where user_id = $1)",
      [userId],
    ),
  );
  await cleanUp(async () => {
    const { error } = await adminClient().auth.admin.deleteUser(userId);
    if (error) throw error;
  });
}

/** A failed cleanup step is logged, and must not stop the next step or hide the original failure. */
async function cleanUp(step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "guest_cleanup_failed", error: describe(error) }));
  }
}
