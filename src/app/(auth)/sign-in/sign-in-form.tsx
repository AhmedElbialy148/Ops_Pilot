"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { signIn } from "../actions";
import styles from "../auth.module.css";

export function SignInForm({ notice }: { notice?: string }) {
  const [state, submit, pending] = useActionState(signIn, { error: notice });
  return (
    <form action={submit} className={styles.form}>
      <label className={styles.field}>
        Email
        <input className={styles.input} name="email" type="email" autoComplete="username" required defaultValue={state.email} />
      </label>
      <label className={styles.field}>
        Password
        <input className={styles.input} name="password" type="password" autoComplete="current-password" required />
      </label>
      <p role="alert" className={styles.error}>{state.error}</p>
      <Button type="submit" disabled={pending}>{pending ? "Signing in…" : "Sign in"}</Button>
    </form>
  );
}
