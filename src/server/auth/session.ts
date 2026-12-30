import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import { pool } from "@/server/db/privileged";
import { SessionCheckTimeout, userClient, withinTimeLimit } from "@/server/db/user";
import { ProblemError } from "@/server/http/problem";
import { runsLeft } from "@/server/runs/limits";
import { isRateLimited, signInUnavailable } from "./credentials";

export type Role = "guest" | "owner";

export type Session = {
  userId: string;
  workspaceId: string;
  role: Role;
  /** Null for the owner, whose workspace is permanent. */
  expiresAt: Date | null;
  /** Until then, by the database's clock when the session was read. */
  msLeft: number | null;
  runsUsed: number;
};

export type Access =
  | { state: "signed_out" | "no_access" | "expired" }
  | { state: "active"; session: Session };

async function verifiedUserId(): Promise<string | null> {
  // getUser asks Supabase to check the token. getSession would trust the cookie as it is.
  const { data, error } = await withinTimeLimit((await userClient()).auth.getUser()).catch((cause: unknown) => {
    throw cause instanceof SessionCheckTimeout ? signInUnavailable() : cause;
  });
  if (data.user) return data.user.id;
  // An outage must not look like being signed out.
  if (error && (isAuthRetryableFetchError(error) || isRateLimited(error))) throw signInUnavailable();
  return null;
}

/** Role and workspace come from the memberships table only, never from the token or the request. */
export async function accessOf(userId: string): Promise<Access> {
  const { rows } = await pool().query(
    `select m.workspace_id, m.role, w.expires_at, w.runs_used,
            extract(epoch from w.expires_at - now())::float8 * 1000 as ms_left, coalesce(w.expires_at <= now(), false) as expired
     from public.memberships m join public.workspaces w on w.id = m.workspace_id
     where m.user_id = $1`,
    [userId],
  );
  const row = rows[0];
  if (!row) return { state: "no_access" };
  if (row.expired) return { state: "expired" };
  return {
    state: "active",
    session: {
      userId,
      workspaceId: row.workspace_id,
      role: row.role,
      expiresAt: row.expires_at,
      msLeft: row.ms_left,
      runsUsed: row.runs_used,
    },
  };
}

/** Checked once per page render, however many components ask. */
export const currentAccess = cache(async (): Promise<Access> => {
  const userId = await verifiedUserId();
  return userId ? accessOf(userId) : { state: "signed_out" };
});

/** For API routes: the verified person, their workspace and their role. */
export async function requireSession(): Promise<Session> {
  const access = await currentAccess();
  if (access.state === "active") return access.session;
  if (access.state === "expired") throw new ProblemError("workspace_expired", "This demo has ended. Start a new one.");
  throw new ProblemError("unauthenticated", "Start the demo or sign in.");
}

/** For API routes only the owner may use. */
export async function requireOwner(): Promise<Session> {
  const session = await requireSession();
  if (session.role !== "owner") throw new ProblemError("forbidden", "Only the owner can do this.");
  return session;
}

/** For pages. Each page calls it: a layout does not run again when moving between its pages. */
export async function requirePageSession(): Promise<Session> {
  const access = await currentAccess();
  if (access.state === "active") return access.session;
  redirect(access.state === "no_access" ? "/sign-in" : "/");
}

/** What the browser may know about its session. */
export function describeSession({ role, expiresAt, runsUsed }: Pick<Session, "role" | "expiresAt" | "runsUsed">) {
  return { role, expiresAt, runsLeft: runsLeft(role, runsUsed) };
}
