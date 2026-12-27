import Link from "next/link";
import { Brand } from "@/components/ui/brand";
import { currentAccess, type Access } from "@/server/auth/session";
import { describe } from "@/server/http/problem";
import { TryDemo } from "./(auth)/try-demo";
import styles from "./page.module.css";

export const dynamic = "force-dynamic";

/** This page is public, so it still opens when the session cannot be checked. */
async function visitorState(): Promise<Access["state"]> {
  try {
    return (await currentAccess()).state;
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "landing_session_check_failed", error: describe(error) }));
    return "signed_out";
  }
}

export default async function LandingPage() {
  const state = await visitorState();
  return (
    <main className={styles.page}>
      <Brand />
      <h1>From an alert to a cause you can check.</h1>
      <p className={styles.lead}>
        OpsPilot spots failures in application logs and opens an incident with the logs and changes around it. An AI
        investigation that links every claim to its evidence is coming next.
      </p>
      {state === "active" ? (
        <p><Link className={styles.primary} href="/overview">Open your workspace</Link></p>
      ) : (
        <>
          {state === "expired" && <p role="status">Your demo has ended. You can start a new one.</p>}
          <TryDemo />
          <p className={styles.note}>
            No account needed. You get a private workspace with a simulated shop to break, for 24 hours.{" "}
            <Link href="/sign-in">Owner sign in</Link>
          </p>
        </>
      )}
    </main>
  );
}
