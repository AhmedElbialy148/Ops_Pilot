"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useActionState, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ProposalCard } from "@/components/approvals/proposal-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { RECORDED_EXAMPLE } from "@/server/evidence/recorded";
import type { Blocked, EarlierResult, LoadedRun, RunResult, Workbench } from "@/server/evidence/workbench";
import type { StartedRun } from "@/server/runs/start";
import { Cancel } from "./cancel";
import { EarlierFindings } from "./earlier-findings";
import { Findings } from "./findings";
import styles from "./investigation.module.css";
import { Notices } from "./notices";
import { Problem } from "./problem";
import type { Progress } from "./progress";
import { Questions } from "./questions";
import { StartForm } from "./start-form";
import { Steps } from "./steps";
import { isActive, useRun } from "./use-run";
import { isCauseKnown, RUN_STATUS } from "./words";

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

  // Until the page's data is up to date, the run that was the latest can be the one with the findings.
  const replaced = isNewer && loaded.run?.result?.findings.length ? { ...loaded.run, result: loaded.run.result } : null;

  const startForm = (label: string) => (
    <>
      <StartForm
        action={start} pending={pending} label={label} blocked={blocked ?? loaded.blocked} runsLeft={loaded.runsLeft}
        demo={loaded.demo} exampleId={loaded.exampleId === incidentId ? null : loaded.exampleId}
      />
      <Problem error={pending ? undefined : error} ended={ended} />
    </>
  );
  // Outside the run, so that a question that is being typed stays when the investigation is repeated.
  const [saved, setSaved] = useState(false);
  const onSaved = useCallback(() => setSaved(true), []);
  if (run) {
    return (
      <div className={styles.panel}>
        <RunView key={run.id} run={run} earlier={replaced ?? loaded.earlier} heading={heading} startForm={startForm} onSaved={onSaved} />
        {(saved || loaded.questions.ready) && (
          <Questions
            investigationId={run.investigationId} loaded={loaded.questions} runsLeft={loaded.runsLeft}
            exampleId={loaded.exampleId === incidentId ? null : loaded.exampleId}
          />
        )}
      </div>
    );
  }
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

type RunViewProps = {
  run: LoadedRun; earlier: EarlierResult | null; heading: RefObject<HTMLHeadingElement | null>; startForm: (label: string) => ReactNode;
  /** The findings can be asked about now. */
  onSaved: () => void;
};

function RunView({ run, earlier, heading, startForm, onSaved }: RunViewProps) {
  const router = useRouter();
  const { progress, result, shown, resumed, status, ended, waiting, unread, readAgain, refresh, goOn } = useRun(run);
  const active = isActive(status);
  const recorded = result?.notices.find(({ code }) => (code as string) === RECORDED_EXAMPLE);
  const notices = (shown?.notices ?? progress.notices).filter((notice) => notice !== recorded);
  const findings = shown?.findings ?? [];
  const proposal = shown?.proposal;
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

  const saved = findings.length > 0 || result?.status === "completed";
  useEffect(() => {
    if (saved) onSaved();
  }, [saved, onSaved]);

  const again = status === "failed" || status === "cancelled" ? "Try again"
    : status === "completed" && result && !recorded && (result.partial || findings.length === 0 || proposal?.status === "expired") ? "Investigate again"
    : null;
  const panel = (
    <Panel className={styles.panel} aria-labelledby="investigation">
      <h2 id="investigation" ref={heading} tabIndex={-1} className={styles.heading}>
        Investigation <Badge tone={RUN_STATUS[status].tone}>{RUN_STATUS[status].label}</Badge>
        {recorded && <Badge>Recorded example</Badge>}
      </h2>
      {/* Changes only with the stage, so that screen readers are not flooded with every search. */}
      <div role="status" className={styles.news}>
        {!ended && <p>{unread ? "The investigation has ended." : describeState(status, progress, result, resumed)}</p>}
        {/* After a decision, the proposal says it. */}
        {waiting && !resumed && <p className={styles.warning}>{waiting}</p>}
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
      <Notices notices={notices} partial={shown?.partial} />
      {shown && findings.length > 0 && <Findings findings={findings} evidence={shown.evidence} />}
      {proposal && (
        <ProposalCard approval={proposal} ticket={progress.ticket} connection={resumed ? waiting : null} ended={ended !== null} onDecided={goOn} onOver={refresh} />
      )}
      <Steps progress={progress} />
      {!active && !ended && <p><Link href={`/investigations/${run.id}`}>See how this investigation worked</Link></p>}
      {active && !resumed && !ended && <Cancel runId={run.id} what="investigation" onDone={refresh} onFocusChange={(has) => (cancelFocused.current = has)} />}
      {again && !ended && startForm(again)}
    </Panel>
  );
  // Findings of its own replace the earlier ones.
  return <>{panel}{earlier && findings.length === 0 && <EarlierFindings {...earlier} />}</>;
}

function describeState(status: LoadedRun["status"], { current, stages }: Progress, result: RunResult | null, resumed: boolean): string {
  if (status === "queued") return "Waiting to start…";
  if (status === "running") {
    if (resumed) return "The decision is saved. Finishing…";
    return current === null ? "Starting…" : `Step ${current + 1} of ${stages.length}: ${stages[current]!.name}`;
  }
  if (status === "failed") return "The investigation failed. What it had collected is kept.";
  if (status === "cancelled") return "The investigation was cancelled. What it had collected is kept.";
  if (!result) return "Loading the result…";
  const count = result.findings.length;
  if (count > 0 && !isCauseKnown(result.findings)) return `The cause is not known. ${count} possible ${count === 1 ? "cause" : "causes"} to check.`;
  if (count > 0) {
    return `${count} likely ${count === 1 ? "cause" : "causes"} found.${status === "waiting_approval" ? " A proposed ticket needs your decision." : ""}`;
  }
  return result.notices.some(({ code }) => code === "nothing_searched") ? "Nothing could be searched." : "No cause was found.";
}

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
