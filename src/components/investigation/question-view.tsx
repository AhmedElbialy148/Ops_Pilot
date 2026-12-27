import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { LoadedQuestion, RunResult } from "@/server/evidence/workbench";
import type { RunStatus } from "@/server/runs/run";
import { Cancel } from "./cancel";
import { EvidencePanel } from "./evidence-panel";
import { Citations } from "./findings";
import styles from "./investigation.module.css";
import { Notices } from "./notices";
import { Problem } from "./problem";
import type { Progress } from "./progress";
import { Steps } from "./steps";
import { isActive, useRun } from "./use-run";
import { RUN_STATUS } from "./words";

type Props = {
  question: LoadedQuestion;
  number: number;
  /** Called once the question is not active any more. */
  onEnd: (id: string) => void;
  /** Shown when there is no answer. */
  askAgain: ReactNode;
};

/** One question with its answer, or with its progress until then. Both texts are only ever shown as text. */
export function QuestionView({ question, number, onEnd, askAgain }: Props) {
  const { id } = question;
  const router = useRouter();
  const { progress, result, status, ended, reconnecting, unread, readAgain, refresh } = useRun(question);
  const [open, setOpen] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const cancelFocused = useRef(false);
  const active = isActive(status);
  const [wasActive] = useState(active);
  const answer = result?.answer;

  useEffect(() => {
    if (active) return;
    onEnd(id);
    // The Cancel button is gone. If it had the focus, that goes to the heading.
    if (cancelFocused.current) heading.current?.focus();
  }, [active, id, onEnd]);
  // A question that fails because of the AI provider is given back, which changes the runs left.
  const failedNow = wasActive && status === "failed";
  useEffect(() => {
    if (failedNow) router.refresh();
  }, [failedNow, router]);

  return (
    <article className={styles.question} aria-labelledby={`question-${id}`}>
      <h3 id={`question-${id}`} ref={heading} tabIndex={-1} className={styles.heading}>
        Question {number} {status !== "completed" && <Badge tone={RUN_STATUS[status].tone}>{RUN_STATUS[status].label}</Badge>}
      </h3>
      <p className={`${styles.asked} ${styles.outside}`}>{question.question}</p>
      <div role="status" className={styles.news}>
        {!ended && (wasActive || !answer) && <p>{unread ? "The question has ended." : describeState(status, progress, result)}</p>}
        {reconnecting && <p className={styles.warning}>Connection lost. Reconnecting…</p>}
      </div>
      <Problem error={ended ?? undefined} ended={ended !== null} />
      {unread && (
        <div className={styles.start}>
          <p role="alert" className={styles.error}>The answer could not load. Check your connection.</p>
          <div><Button variant="secondary" onClick={readAgain}>Load the answer</Button></div>
        </div>
      )}
      {result?.failure && <p className={styles.error}>{result.failure.message}</p>}
      <Notices notices={result?.notices ?? progress.notices} partial={result?.partial} />
      {answer && <p className={`${styles.answer} ${styles.outside}`}>{answer.text}</p>}
      {result && answer && answer.citations.length > 0 && (
        <Citations
          name="Evidence for this answer" onOpen={setOpen}
          items={result.evidence.filter((item) => answer.citations.some(({ evidenceId }) => evidenceId === item.id))}
        />
      )}
      {active && !ended && (
        <>
          <Steps progress={progress} />
          <Cancel runId={id} what="question" onDone={refresh} onFocusChange={(has) => (cancelFocused.current = has)} />
        </>
      )}
      {result && !answer && !ended && askAgain}
      {!active && !ended && <p className={styles.muted}><Link href={`/investigations/${id}`} prefetch={false}>See the steps of this question</Link></p>}
      {open && <EvidencePanel key={open} id={open} onClose={() => setOpen(null)} />}
    </article>
  );
}

function describeState(status: RunStatus, { current, stages }: Progress, result: RunResult | null): string {
  if (status === "queued") return "Waiting to start…";
  if (status === "running") return current === null ? "Starting…" : `Step ${current + 1} of ${stages.length}: ${stages[current]!.name}`;
  if (status === "failed") return "This question failed.";
  if (status === "cancelled") return "This question was cancelled.";
  if (!result) return "Loading the answer…";
  return result.answer ? "Answered." : "There is no answer.";
}
