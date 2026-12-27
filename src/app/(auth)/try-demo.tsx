"use client";

import { useRouter } from "next/navigation";
import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import styles from "./auth.module.css";

export function TryDemo() {
  const router = useRouter();
  // A form action, so a click made before the page is interactive is not lost.
  const [error, start, pending] = useActionState(async (): Promise<string | null> => {
    try {
      const reply = await fetch("/api/session/guest", { method: "POST" });
      if (!reply.ok) return ((await reply.json()) as { detail: string }).detail;
    } catch {
      return "The demo could not start. Check your connection and try again.";
    }
    router.push("/overview");
    return null;
  }, null);

  return (
    <form action={start} className={styles.form}>
      <Button type="submit" disabled={pending}>{pending ? "Starting the demo…" : "Try the demo"}</Button>
      <p role="alert" className={styles.error}>{error}</p>
    </form>
  );
}
