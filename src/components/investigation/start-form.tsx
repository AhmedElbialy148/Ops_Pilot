import Link from "next/link";
import type { MouseEvent } from "react";
import { Button } from "@/components/ui/button";
import type { Blocked } from "@/server/evidence/workbench";
import styles from "./investigation.module.css";

type Props = {
  action: (form: FormData) => void;
  pending: boolean;
  label: string;
  blocked: Blocked | null;
  runsLeft: number | null;
  demo: boolean;
  /** Null when there is none, or when it is the incident on this page. */
  exampleId: string | null;
};

/** Starts an investigation, or says why that is not possible and what to do instead. */
export function StartForm({ action, pending, label, blocked, runsLeft, demo, exampleId }: Props) {
  if (blocked) return <NotPossible blocked={blocked} reason={REASON[blocked]} exampleId={exampleId} />;
  return (
    <form action={action} className={styles.start} aria-label={label}>
      {demo && (
        <label className={styles.option}>
          <input type="checkbox" name="simulateFailure" value="search_logs" />
          <span>
            Make the log search fail once
            <span className={styles.muted}>Shows how OpsPilot tries again.</span>
          </span>
        </label>
      )}
      <div className={styles.row}>
        {/* Not `disabled`, which would take the focus away from someone using the keyboard. */}
        <Button
          type="submit" aria-disabled={pending} className={pending ? styles.pending : ""}
          onClick={(event: MouseEvent) => pending && event.preventDefault()}
        >
          {pending ? "Starting…" : label}
        </Button>
        {runsLeft !== null && (
          <span className={styles.muted}>{runsLeft} {runsLeft === 1 ? "run" : "runs"} left in this demo</span>
        )}
      </div>
    </form>
  );
}

const REASON: Record<Blocked, string> = {
  state_conflict: "This incident is closed, so it cannot be investigated any more.",
  ai_not_allowed: "AI use is off for this project, so its logs are not sent to an AI provider. The logs and changes around the failure are on this page.",
  guest_runs_disabled: "Live investigations are off for guests right now.",
  run_limit_reached: "You have used all investigations of this demo.",
  daily_limit_reached: "Today's demo investigations are used up. Try again after midnight UTC.",
};

/** Why the AI cannot be used now, and what to do instead. */
export function NotPossible({ blocked, reason, exampleId }: { blocked: Blocked; reason: string; exampleId: string | null }) {
  return (
    <div className={styles.blocked}>
      <p>{reason}</p>
      {blocked === "state_conflict" ? <p><Link href="/incidents">Show all incidents</Link></p>
        : blocked === "ai_not_allowed" ? <p><Link href="/integrations">Turn on AI use in Integrations</Link></p>
        : exampleId && (
          <p><Link href={`/incidents/${exampleId}`}>Open the recorded example</Link></p>
        )}
    </div>
  );
}
