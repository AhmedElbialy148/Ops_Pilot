"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useActionState, useEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { RECORDED_EXAMPLE } from "@/server/evidence/recorded";
import type { Blocked, Workbench } from "@/server/evidence/workbench";
import type { StartedRun } from "@/server/runs/start";
import { Findings } from "./findings";
import styles from "./investigation.module.css";
import { STAGES } from "./progress";
import { StartForm } from "./start-form";
import { Steps } from "./steps";
import { isActive, useRun, type LoadedRun } from "./use-run";
import { describeNotice, RUN_STATUS } from "./words";

type Started = { run?: StartedRun; blocked?: Blocked; error?: string; ended?: boolean };

/** Starts, follows and shows the investigation of one incident. */
export function InvestigationPanel({ incidentId, loaded }: { incidentId: string; loaded: Workbench }) {
  const router = useRouter();
  const heading = useRef<HTMLHeadingElement>(null);
  // A form action, so a click made before the page is interactive is not lost.
  const [{ run: started, blocked, error, ended }, start, pending] = useActionState(async (last: Started, form: FormData): Promise<Started> => {
    const reply = await startInvestigation(incidentId, form);
    // Starting also changes the incident's status and timeline, and a refusal means that this page is out of date.
    if (reply.run || reply.blocked) router.refresh();
    return { run: last.run, ...reply };
  }, {});

  // The button that was pressed is gone, so the focus goes to the heading above what replaced it.
  useEffect(() => {
    if (started || blocked) heading.current?.focus();
  }, [started, blocked]);

  // The page's own data can be older than the reply, or newer after a reload of its data.
  const isNewer = started && started.id !== loaded.run?.id && started.createdAt > (loaded.run?.createdAt ?? "");
  const run: LoadedRun | null = isNewer ? { ...started, events: [], result: null } : loaded.run;

  const startForm = (label: string) => (
    <>
      <StartForm
        action={start} pending={pending} label={label} blocked={blocked ?? loaded.blocked} runsLeft={loaded.runsLeft}
        demo={loaded.demo} exampleId={loaded.exampleId === incidentId ? null : loaded.exampleId}
      />
      <Problem error={pending ? undefined : error} ended={ended} />
    </>
  );
  if (run) return <RunView key={run.id} run={run} heading={heading} startForm={startForm} />;
  return (
    <Panel className={styles.panel} aria-labelledby="investigation">
      <h2 id="investigation" ref={heading} tabIndex={-1} className={styles.heading}>Investigation</h2>
      {!(blocked ?? loaded.blocked) && (
        <p>
          OpsPilot reads the logs, recent changes and runbooks, then suggests a likely cause. Every claim links to its
          evidence. Nothing is changed in the app.
        </p>
      )}
      {startForm("Start investigation")}
    </Panel>
  );
}

type RunViewProps = { run: LoadedRun; heading: RefObject<HTMLHeadingElement | null>; startForm: (label: string) => ReactNode };

function RunView({ run, heading, startForm }: RunViewProps) {
  const router = useRouter();
  const { progress, result, status, ended, reconnecting, unread, readAgain, refresh } = useRun(run);
  const active = isActive(status);
  const recorded = result?.notices.find(({ code }) => (code as string) === RECORDED_EXAMPLE);
  const notices = (result?.notices ?? progress.notices).filter((notice) => notice !== recorded);
  const findings = result?.findings ?? [];
  const failure = result?.failure;

  // A run that fails because of the AI provider is given back, which changes the runs left. Not on the first render.
  const wasActive = useRef(active);
  const cancelFocused = useRef(false);
  useEffect(() => {
    if (active === wasActive.current) return;
    wasActive.current = active;
    if (active) return;
    if (status === "failed") router.refresh();
    // The Cancel button is gone. If it had the focus, that goes to the heading.
    if (cancelFocused.current) heading.current?.focus();
  }, [active, status, router, heading]);

  const again = status === "failed" || status === "cancelled" ? "Try again"
    : status === "completed" && result && !recorded && (result.partial || findings.length === 0) ? "Investigate again"
    : null;
  return (
    <Panel className={styles.panel} aria-labelledby="investigation">
      <h2 id="investigation" ref={heading} tabIndex={-1} className={styles.heading}>
        Investigation <Badge tone={RUN_STATUS[status].tone}>{RUN_STATUS[status].label}</Badge>
        {recorded && <Badge>Recorded example</Badge>}
      </h2>
      {/* Changes only with the stage, so that screen readers are not flooded with every search. */}
      <div role="status" className={styles.news}>
        {!ended && <p>{unread ? "The investigation has ended." : describeState(status, progress.current, result && findings.length)}</p>}
        {reconnecting && <p className={styles.warning}>Connection lost. Reconnecting…</p>}
      </div>
      {recorded && <p className={styles.muted}>{recorded.message}</p>}
      <Problem error={ended ?? undefined} ended={ended !== null} />
      {unread && (
        <div className={styles.start}>
          <p role="alert" className={styles.error}>The result could not load. Check your connection.</p>
          <div><Button variant="secondary" onClick={readAgain}>Load the result</Button></div>
        </div>
      )}
      {failure && <p className={styles.error}>{failure.message}</p>}
      {(notices.length > 0 || result?.partial) && (
        <div className={styles.notices}>
          {result?.partial && <h3 className={styles.subheading}>Some evidence is missing</h3>}
          <ul aria-label="Notices">
            {notices.map(({ code, message }) => <li key={message} data-code={code} className={styles.outside}>{describeNotice(message)}</li>)}
          </ul>
        </div>
      )}
      {result && findings.length > 0 && <Findings findings={findings} evidence={result.evidence} />}
      <Steps progress={progress} />
      {!active && !ended && <p><Link href={`/investigations/${run.id}`}>See how this investigation worked</Link></p>}
      {active && !ended && <Cancel runId={run.id} onDone={refresh} onFocusChange={(has) => (cancelFocused.current = has)} />}
      {again && !ended && startForm(again)}
    </Panel>
  );
}

function describeState(status: LoadedRun["status"], current: number | null, findings: number | null): string {
  if (status === "queued") return "Waiting to start…";
  if (status === "running") {
    return current === null ? "Starting…" : `Step ${current + 1} of ${STAGES.length}: ${STAGES[current]!.name}`;
  }
  if (status === "failed") return "The investigation failed. What it had collected is kept.";
  if (status === "cancelled") return "The investigation was cancelled. What it had collected is kept.";
  if (findings === null) return "Loading the result…";
  return findings === 0 ? "No cause was found."
    : `${findings} likely ${findings === 1 ? "cause" : "causes"} found.`;
}

type CancelProps = { runId: string; onDone: () => Promise<unknown>; onFocusChange: (hasFocus: boolean) => void };

function Cancel({ runId, onDone, onFocusChange }: CancelProps) {
  const [{ error, ended }, cancel, pending] = useActionState(async (): Promise<Started> => {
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
          {pending ? "Cancelling…" : "Cancel investigation"}
        </Button>
        <span className={styles.muted}>You can leave this page. The investigation continues when you come back.</span>
      </div>
      <Problem error={pending ? undefined : error} ended={ended} />
    </form>
  );
}

/** Always present, so that screen readers announce what appears in it. */
const Problem = ({ error, ended }: { error?: string; ended?: boolean }) => (
  <div role="alert" className={styles.error}>
    {error && <p>{error} {ended && <Link href="/">Go to the start page</Link>}</p>}
  </div>
);

const BLOCKED: Record<Blocked, true> = {
  state_conflict: true, ai_not_allowed: true, guest_runs_disabled: true, run_limit_reached: true, daily_limit_reached: true,
};

async function startInvestigation(incidentId: string, form: FormData): Promise<Started> {
  try {
    const reply = await fetch(`/api/incidents/${incidentId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(form.has("simulateFailure") ? { simulateFailure: form.get("simulateFailure") } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await reply.json();
    if (reply.ok) return { run: body };
    if (Object.hasOwn(BLOCKED, body.code)) return { blocked: body.code };
    return { error: body.detail, ended: reply.status === 401 };
  } catch {
    // It may have started. Trying again is safe: the reply is then the run that is active.
    return { error: "OpsPilot did not answer. Check your connection and try again." };
  }
}
