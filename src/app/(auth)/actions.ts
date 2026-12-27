"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireSameOrigin } from "@/server/auth/origin";
import { signInOwner } from "@/server/auth/owner";
import { SessionCheckTimeout, userClient, withinTimeLimit } from "@/server/db/user";
import { describe, ProblemError } from "@/server/http/problem";

export type SignInState = { error?: string; email?: string };

const credentials = z.object({ email: z.string().trim().min(1).max(320), password: z.string().min(1).max(200) });

export async function signIn(_previous: SignInState, form: FormData): Promise<SignInState> {
  const input = credentials.safeParse({ email: form.get("email"), password: form.get("password") });
  if (!input.success) return { error: "Enter your email and password." };
  const { email, password } = input.data;
  try {
    const sent = await headers();
    requireSameOrigin(sent);
    await signInOwner(email, password, sent);
  } catch (error) {
    if (error instanceof ProblemError) return { error: error.detail, email };
    console.error(JSON.stringify({ level: "error", event: "sign_in_failed", error: describe(error) }));
    return { error: "Something went wrong. Try again.", email };
  }
  redirect("/overview");
}

export async function signOut(): Promise<void> {
  requireSameOrigin(await headers());
  // This browser only; other devices stay signed in.
  try {
    await withinTimeLimit((await userClient()).auth.signOut({ scope: "local" }));
  } catch (error) {
    if (!(error instanceof SessionCheckTimeout)) throw error;
    // Supabase is not answering. Leaving must still work in this browser.
    const store = await cookies();
    for (const { name } of store.getAll()) if (/^sb-.+-auth-token/.test(name)) store.delete(name);
  }
  redirect("/");
}
