"use client";

import { useRouter } from "next/navigation";
import { useActionState, useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import type { Blocked, LoadedQuestion, Workbench } from "@/server/evidence/workbench";
import type { AskedQuestion } from "@/server/runs/ask";
import { MAX_QUESTION } from "@/server/runs/vocabulary";
import styles from "./investigation.module.css";
import { Problem } from "./problem";
import { QuestionView } from "./question-view";
import { NotPossible } from "./start-form";
import { isActive } from "./use-run";

type Reason = NonNullable<Workbench["questions"]["blocked"]>;
type Refusal = {
  blocked?: Reason;
  error?: string;
  /** The text itself was refused. */
  invalid?: boolean;
  /** Something else has to end first, such as another question. */
  conflict?: boolean;
  ended?: boolean;
};
type Props = {
  investigationId: string;
  loaded: Workbench["questions"];
  runsLeft: number | null;
  /** Null when there is none, or when it is the incident on this page. */
  exampleId: string | null;
};

const EXAMPLES = ["Did this happen before the last change?", "When did the errors start?"];
/** From here on, the number of characters is shown. */
const NEAR_LIMIT = MAX_QUESTION - 200;

/** Questions about the findings of one investigation, with their answers, and the box for the next one. */
export function Questions({ investigationId, loaded, runsLeft, exampleId }: Props) {
  const router = useRouter();
  const heading = useRef<HTMLHeadingElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [refusal, setRefusal] = useState<Refusal>({});
  const [over, setOver] = useState<readonly string[]>([]);
  // A form action, so a click made before the page is interactive is not lost.
  const [sent, ask, pending] = useActionState(async (earlier: AskedQuestion[], form: FormData) => {
    const question = String(form.get("question") ?? "").replaceAll("\r\n", "\n");
    const { run, ...refused } = await send(investigationId, question);
    setRefusal(refused);
    // Accepted: only now is the text not needed any more, unless someone went on typing.
    if (run) setText((now) => (now === question ? "" : now));
    // The runs left have changed, or this page is out of date.
    if (run || refused.blocked || refused.conflict) router.refresh();
    return run ? [...earlier, run] : earlier;
  }, []);

  const onEnd = useCallback((id: string) => {
    setOver((ids) => (ids.includes(id) ? ids : [...ids, id]));
    setRefusal((now) => (now.conflict ? {} : now));
  }, []);
  // The button that was pressed may be gone, such as "Ask again".
  useEffect(() => {
    if (sent.length && document.activeElement === document.body) heading.current?.focus();
  }, [sent]);

  const asked: LoadedQuestion[] = [
    ...loaded.asked,
    ...sent.filter(({ id }) => !loaded.asked.some((one) => one.id === id)).map((run) => ({ ...run, events: [], result: null })),
  ];
  const busy = asked.some(({ id, status }) => isActive(status) && !over.includes(id));
  const blocked = refusal.blocked ?? loaded.blocked;
  const off = pending || busy;
  const length = text.trim().length;

  const button = {
    type: "submit" as const,
    // Not `disabled`, which would take the focus away from someone using the keyboard.
    "aria-disabled": off,
    className: off ? styles.pending : "",
    onClick: (event: MouseEvent) => off && event.preventDefault(),
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    if (!off && !blocked) event.currentTarget.form?.requestSubmit();
  };

  return (
    <Panel className={styles.panel} aria-labelledby="questions">
      <h2 id="questions" ref={heading} tabIndex={-1} className={styles.heading}>Questions</h2>
      {loaded.older > 0 && <p className={styles.muted}>Only the latest {loaded.asked.length} questions are shown.</p>}
      {asked.length > 0 && (
        <ol className={styles.questions} aria-label="Questions and answers">
          {asked.map((question, index) => (
            <li key={question.id}>
              <QuestionView
                question={question} number={loaded.older + index + 1} onEnd={onEnd}
                askAgain={index === asked.length - 1 && !busy && !blocked && (
                  <form action={ask}>
                    <input type="hidden" name="question" value={question.question} />
                    <Button {...button} variant="secondary">Ask again</Button>
                  </form>
                )}
              />
            </li>
          ))}
        </ol>
      )}

      {/* The text stays readable when it cannot be sent any more. */}
      {(!blocked || text) && (
        <form action={ask} className={styles.ask} aria-label="Ask a question">
          <label htmlFor="question">Your question</label>
          <textarea
            id="question" name="question" ref={box} rows={3} value={text} readOnly={blocked !== null}
            aria-invalid={refusal.invalid ?? false} aria-describedby="question-notes question-problem"
            onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown}
          />
          <div id="question-notes" className={styles.muted}>
            {length >= NEAR_LIMIT && (
              <p className={length > MAX_QUESTION ? styles.warning : ""}>
                {length.toLocaleString("en-US")} of {MAX_QUESTION.toLocaleString("en-US")} characters
              </p>
            )}
            {busy ? <p>You can ask the next question when this one has ended.</p>
              : !blocked && runsLeft !== null && (
                <p>Each question uses one run. {runsLeft} {runsLeft === 1 ? "run" : "runs"} left in this demo.</p>
              )}
          </div>
          {!blocked && (
            <div className={styles.row}>
              <Button {...button}>{pending ? "Asking…" : "Ask"}</Button>
              {!text && <span className={styles.muted}>Examples:</span>}
              {!text && EXAMPLES.map((example) => (
                <button
                  key={example} type="button" className={styles.citation}
                  onClick={() => {
                    setText(example);
                    box.current?.focus();
                  }}
                >
                  {example}
                </button>
              ))}
            </div>
          )}
        </form>
      )}
      <Problem id="question-problem" error={pending ? undefined : refusal.error} ended={refusal.ended} />
      {blocked && <NotPossible blocked={blocked} reason={REASON[blocked]} exampleId={exampleId} />}
    </Panel>
  );
}

const REASON: Record<Reason, string> = {
  ai_not_allowed: "AI use is off for this project: AI investigations of connected apps are not available yet, so its logs are not sent to an AI provider.",
  guest_runs_disabled: "Live questions are off for guests right now.",
  run_limit_reached: "You have used all runs of this demo, so you cannot ask another question.",
  daily_limit_reached: "Today's demo runs are used up. Try again after midnight UTC.",
};
const isReason = (code: Blocked | string): code is Reason => Object.hasOwn(REASON, code);

async function send(investigationId: string, question: string): Promise<Refusal & { run?: AskedQuestion }> {
  try {
    const reply = await fetch(`/api/investigations/${investigationId}/questions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await reply.json();
    if (reply.ok) return { run: body };
    if (isReason(body.code)) return { blocked: body.code };
    return {
      error: body.errors?.[0]?.message ?? body.detail, invalid: reply.status === 422, conflict: reply.status === 409,
      ended: reply.status === 401,
    };
  } catch {
    // It may have been accepted. The page then shows it after a reload of its data.
    return { error: "OpsPilot did not answer. Check your connection and try again.", conflict: true };
  }
}
