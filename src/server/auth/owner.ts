import "server-only";
import { pool } from "@/server/db/privileged";
import { ProblemError } from "@/server/http/problem";
import { clientAddress } from "./client-address";
import { isRateLimited, logSignInFailure, saveSession, signInClient, signInUnavailable } from "./credentials";
import { accessOf } from "./session";

// The same answer for a wrong password and for an account without a workspace, so it does not reveal which exist.
const noAccess = () =>
  new ProblemError("unauthenticated", "This account has no access. Check the email and password, or try the demo.");

/** Signs the owner in. Any other account is refused and nothing is created for it. */
export async function signInOwner(email: string, password: string, headers: Headers): Promise<void> {
  const client = signInClient(clientAddress(headers));
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) {
    if (isRateLimited(error)) throw new ProblemError("rate_limited", "Too many attempts. Try again in a few minutes.");
    if (!error.status || error.status >= 500) {
      logSignInFailure("owner", error);
      throw signInUnavailable();
    }
    throw noAccess();
  }
  const access = await accessOf(data.user.id);
  if (access.state !== "active" || access.session.role !== "owner") {
    await client.auth.signOut({ scope: "local" });
    throw noAccess();
  }
  await pool().query(
    "insert into public.audit_events (workspace_id, actor_id, action) values ($1, $2, 'owner_signed_in')",
    [access.session.workspaceId, data.user.id],
  );
  // Last, so that a failure above never leaves the browser signed in.
  await saveSession(data.session);
}
