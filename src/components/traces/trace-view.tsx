import Link from "next/link";
import type { ReactNode } from "react";
import { APPROVAL_STATUS } from "@/components/approvals/words";
import { Time } from "@/components/incidents/badges";
import shared from "@/components/incidents/incidents.module.css";
import { Panel } from "@/components/ui/panel";
import type { TraceEntry } from "@/server/traces/entries";
import type { Trace } from "@/server/traces/trace";
import { RunStatusBadge } from "./run-list";
import styles from "./traces.module.css";
import { describeDuration, describeStep, formatCount, formatDuration, isFinished, RUN_STATUS, totalTokens } from "./words";

// Text here comes from models and monitored apps and may be hostile. It is only ever shown as text.

export function TraceView({ trace }: { trace: Trace }) {
  const { id, status, incident, question, entries } = trace;
  const finished = isFinished(trace);
  return (
    <div className={shared.page}>
      <header className={shared.stack}>
        <p className={shared.muted}><Link href="/investigations">Investigations</Link> / Incident #{incident.number}</p>
        <h1>{question === null ? "How this investigation worked" : "How this question was answered"}</h1>
        <p className={shared.outside}>
          <Link href={`/incidents/${incident.id}`}>Incident #{incident.number}: {incident.title}</Link>
        </p>
        {question !== null && <p className={`${shared.outside} ${styles.asked}`}><strong>Question:</strong> {question}</p>}
      </header>

      <div className={shared.columns}>
        <div className={shared.side}>
          <Panel className={shared.stack} aria-labelledby="summary">
            <h2 id="summary" className={shared.heading}>Summary <RunStatusBadge status={status} /></h2>
            <Totals trace={trace} />
          </Panel>
        </div>

        <div className={shared.main}>
          <Panel className={shared.stack} aria-labelledby="trace">
            <h2 id="trace" className={shared.heading}>Trace</h2>
            <p className={shared.muted}>In the order in which it happened. Times are in UTC.</p>
            {!finished && (
              <p>
                This run is not finished. {entries.length ? "This is what has happened so far." : "Nothing has happened yet."}{" "}
                <Link href={`/investigations/${id}`} prefetch={false}>Refresh</Link>
              </p>
            )}
            {entries.length > 0 ? (
              <ol className={styles.trace} aria-label="Trace">
                {entries.map((entry, index) => (
                  <li key={index} data-tone={toneOf(entry)}>
                    <time dateTime={entry.at}>{entry.at.slice(11, 23)}</time>
                    <span className={styles.tag}>[{TAG[entry.kind]}]</span>
                    <div className={styles.what}><Entry entry={entry} finished={finished} /></div>
                  </li>
                ))}
              </ol>
            ) : finished && <p>No steps were recorded for this run.</p>}
          </Panel>
        </div>
      </div>
    </div>
  );
}

function Totals({ trace }: { trace: Trace }) {
  const { startedAt, usage, callsWithoutUsage } = trace;
  const { total, incomplete } = totalTokens(usage);
  return (
    <dl className={shared.facts}>
      <Fact name="Started">{startedAt ? <Time at={startedAt} /> : "Not started"}</Fact>
      {startedAt && <Fact name="Duration">{describeDuration(trace)}</Fact>}
      <Fact name="Model calls">{usage.modelCalls}</Fact>
      {usage.modelCalls > 0 && (
        <>
          <Fact name="Input tokens">{formatCount(usage.inputTokens)}</Fact>
          <Fact name="Output tokens">{formatCount(usage.outputTokens)}</Fact>
          <Fact name={incomplete ? "Total tokens (incomplete)" : "Total tokens"}>{formatCount(total)}</Fact>
          {callsWithoutUsage > 0 && (
            <Fact name="Model calls without a token count">{callsWithoutUsage} of {usage.modelCalls}: not reported</Fact>
          )}
        </>
      )}
    </dl>
  );
}

const Fact = ({ name, children }: { name: string; children: ReactNode }) => <div><dt>{name}</dt><dd>{children}</dd></div>;

const TAG: Record<TraceEntry["kind"], string> = {
  step: "STEP", tool: "TOOL", warning: "WARNING", finding: "FINDING", proposal: "PROPOSAL", decision: "DECISION", ticket: "TICKET", status: "RUN",
};

function toneOf(entry: TraceEntry) {
  if (entry.kind === "warning") return "warning";
  if (entry.kind === "finding" || entry.kind === "ticket") return "success";
  if (entry.kind === "decision") return APPROVAL_STATUS[entry.status].tone;
  if (entry.kind === "status" && entry.status !== "running") return RUN_STATUS[entry.status].tone;
  if (entry.kind === "tool" && (entry.status === "failed" || entry.status === "denied")) return "danger";
  return "neutral";
}

function Entry({ entry, finished }: { entry: TraceEntry; finished: boolean }) {
  // Of a step or call that was cut off, or is still going on.
  const open = finished ? "Did not finish" : "Not finished yet";
  switch (entry.kind) {
    case "step":
      return (
        <>
          <p><strong>{describeStep(entry.step)}</strong></p>
          <p>{entry.summary === null ? open : <>{entry.summary} <Took ms={entry.durationMs} /></>}</p>
        </>
      );
    case "tool":
      return (
        <>
          <p><strong>{entry.tool}</strong> · attempt {entry.attempt}</p>
          {entry.arguments !== null && <p>Input: {entry.arguments}</p>}
          {entry.status === "denied" ? <p><Outcome>Denied</Outcome>, so it did not run. {entry.reason}</p>
            : entry.status === null ? <p>{open}</p>
            : <p><Outcome>{entry.status === "ok" ? "Succeeded" : "Failed"}</Outcome> <Took ms={entry.durationMs} />: {entry.result}</p>}
        </>
      );
    case "warning":
      return <p>{entry.message}</p>;
    case "finding":
      return <p>{entry.title}</p>;
    case "proposal":
      return (
        <>
          <p><strong>{entry.title}</strong></p>
          <p className={styles.proposal}>{entry.body}</p>
        </>
      );
    case "decision":
      return (
        <>
          <p><Outcome>{APPROVAL_STATUS[entry.status].label}</Outcome>{entry.by && ` by ${entry.by.charAt(0).toLowerCase()}${entry.by.slice(1)}`}</p>
          {entry.reason && <p>Reason: {entry.reason}</p>}
        </>
      );
    case "ticket":
      // A trace knows only the number, which works in the address too.
      return <p><Link href={`/tickets/${entry.number}`} prefetch={false}><Outcome>Ticket #{entry.number} was created</Outcome></Link></p>;
    case "status":
      return (
        <>
          <p><Outcome>{entry.status === "running" ? entry.again ? "Continued" : "Started" : RUN_STATUS[entry.status].label}</Outcome></p>
          {entry.failure && <p>{entry.failure}</p>}
        </>
      );
  }
}

const Outcome = ({ children }: { children: ReactNode }) => <span className={styles.outcome}>{children}</span>;

const Took = ({ ms }: { ms: number | null }) => ms !== null && <span className={styles.took}>({formatDuration(ms)})</span>;
