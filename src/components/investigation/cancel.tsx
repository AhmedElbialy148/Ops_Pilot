import { useActionState, type MouseEvent } from "react";
import { Button } from "@/components/ui/button";
import styles from "./investigation.module.css";
import { Problem } from "./problem";

type Reply = { error?: string; ended?: boolean };
type Props = {
  runId: string;
  /** What is cancelled, such as "investigation". */
  what: string;
  onDone: () => Promise<unknown>;
  onFocusChange: (hasFocus: boolean) => void;
};

export function Cancel({ runId, what, onDone, onFocusChange }: Props) {
  const [{ error, ended }, cancel, pending] = useActionState(async (): Promise<Reply> => {
    try {
      const reply = await fetch(`/api/runs/${runId}/cancel`, { method: "POST", signal: AbortSignal.timeout(15_000) });
      if (reply.ok || reply.status === 409) {
        // The stream reports the end too. If this fails, that is enough.
        await onDone().catch(() => {});
        return {};
      }
      return { error: (await reply.json()).detail, ended: reply.status === 401 };
    } catch {
      return { error: "OpsPilot did not answer. Check your connection and try again." };
    }
  }, {});
  return (
    <form action={cancel} className={styles.start}>
      <div className={styles.row}>
        <Button
          type="submit" variant="secondary" aria-disabled={pending} className={pending ? styles.pending : ""}
          onFocus={() => onFocusChange(true)}
          onBlur={() => onFocusChange(false)}
          onClick={(event: MouseEvent) => pending && event.preventDefault()}
        >
          {pending ? "Cancelling…" : `Cancel ${what}`}
        </Button>
        <span className={styles.muted}>You can leave this page. The {what} continues when you come back.</span>
      </div>
      <Problem error={pending ? undefined : error} ended={ended} />
    </form>
  );
}
