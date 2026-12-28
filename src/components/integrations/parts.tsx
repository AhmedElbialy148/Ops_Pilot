"use client";

import Link from "next/link";
import { useState, type ComponentProps, type MouseEvent } from "react";
import { Button } from "@/components/ui/button";
import styles from "./integrations.module.css";
import type { Refusal } from "./send";

/** Not `disabled` while it works, which would take the focus away from someone using the keyboard. */
export function Submit({ pending, busy, children, ...props }: ComponentProps<typeof Button> & { pending: boolean; busy: string }) {
  return (
    <Button
      type="submit" aria-disabled={pending} className={pending ? styles.pending : ""}
      onClick={(event: MouseEvent) => pending && event.preventDefault()} {...props}
    >
      {pending ? busy : children}
    </Button>
  );
}

/** Always present, so that screen readers announce what appears in it. */
export const Problem = ({ error, ended }: Partial<Refusal>) => (
  <div role="alert" className={styles.error}>
    {error && <p>{error} {ended && <Link href="/sign-in">Sign in again</Link>}</p>}
  </div>
);

type FieldProps = ComponentProps<"input"> & { label: string; hint?: string };

export function Field({ label, hint, id, ...props }: FieldProps & { id: string }) {
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      <input id={id} aria-describedby={hint && `${id}-hint`} {...props} />
      {hint && <p id={`${id}-hint`} className={styles.muted}>{hint}</p>}
    </div>
  );
}

/** Text to paste elsewhere, with a button that copies it. */
export function Copyable({ label, text }: { label: string; text: string }) {
  const [state, setState] = useState<"" | "copied" | "failed">("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      // Browsers refuse it without HTTPS, or when the person said no.
      setState("failed");
    }
  }
  return (
    <div className={styles.copyable}>
      {/* Focusable, so that the keyboard can scroll it. */}
      <pre tabIndex={0} role="region" aria-label={label}>{text}</pre>
      <div className={styles.row}>
        <Button variant="secondary" onClick={copy}>Copy<span className={styles.hidden}> {label.toLowerCase()}</span></Button>
        <span role="status" className={styles.muted}>
          {state === "copied" ? "Copied." : state === "failed" && "Copying did not work. Select the text and copy it yourself."}
        </span>
      </div>
    </div>
  );
}
