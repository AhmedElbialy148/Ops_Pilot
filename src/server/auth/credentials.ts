import "server-only";
import { createClient, type AuthError, type Session as Tokens } from "@supabase/supabase-js";
import { env } from "@/server/db/env";
import { userClient } from "@/server/db/user";
import { describe, ProblemError } from "@/server/http/problem";

/**
 * Signs people in without touching the browser's cookies, so a failed attempt leaves the current session alone.
 * Supabase limits sign-ins per address and accepts a forwarded address only with the secret key. Without it,
 * every visitor would share this server's limit.
 */
export function signInClient(address: string | null) {
  return createClient(env.supabaseUrl(), env.secretKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: address ? { "Sb-Forwarded-For": address } : {} },
  });
}

/** Stores a person's own tokens in the session cookie. */
export async function saveSession(tokens: Tokens): Promise<void> {
  const { error } = await (await userClient()).auth.setSession(tokens);
  if (error) {
    logSignInFailure("save_session", error);
    throw signInUnavailable();
  }
}

export const isRateLimited = (error: AuthError) => error.status === 429;

/** Visitors see a general message, so the reason that Supabase gave is only here. */
export function logSignInFailure(step: "guest" | "owner" | "save_session", error: AuthError | null): void {
  console.error(JSON.stringify({ level: "error", event: "sign_in_failed", step, status: error?.status, error: describe(error) }));
}

export const signInUnavailable = () =>
  new ProblemError("provider_unavailable", "Sign-in is not available right now. Try again shortly.");
