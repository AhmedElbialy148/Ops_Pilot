"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useActionState, useEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import type { IncidentLink, IncidentOfProject } from "@/server/incidents/incident";
import type { StatusConflict } from "@/server/incidents/status";
import type { Status } from "@/server/incidents/vocabulary";
import type { ReportState } from "@/server/reports/data";
import { SeverityBadge, StatusBadge, Time } from "./badges";
import { ExportReport } from "./export-report";
import styles from "./incidents.module.css";
import { describeEvent, STATUS } from "./words";

type Result = {
  /** The incident as the last reply described it. */
  reply?: IncidentOfProject;
  news?: string;
  error?: string;
  active?: IncidentLink;
  /** The demo or the sign-in has ended, so nothing more can be done here. */
  ended?: boolean;
  /** The change to offer again. */
  retry?: Status;
};

type Props = { initial: IncidentOfProject; report: ReportState; investigation: ReactNode; changes: ReactNode; logs: ReactNode };

/** The page of one incident. A status change here updates the status and timeline at once, and the rest a moment later. */
export function IncidentView({ initial, report, investigation, changes, logs }: Props) {
  const router = useRouter();
  // A form action, so a click made before the page is interactive is not lost.
  const [result, change, pending] = useActionState(changeStatus.bind(null, initial.id), {});
  const { reply, news, error, active, ended, retry } = result;
  const incident = reply && reply.timeline.total > initial.timeline.total ? reply : initial;

  // Other screens kept by the browser, such as the queue behind Back, still show the old status.
  useEffect(() => {
    if (reply) router.refresh();
  }, [reply, router]);

  // The button that was pressed is gone after a change, so the focus goes to the status it changed. A change that came
  // from elsewhere, such as from starting an investigation, must not move the focus.
  const heading = useRef<HTMLHeadingElement>(null);
  const seen = useRef(incident.status);
  useEffect(() => {
    if (seen.current === incident.status) return;
    seen.current = incident.status;
    if (reply?.status === incident.status) heading.current?.focus();
  }, [incident.status, reply]);

  // Not `disabled`, which would take the focus away from someone using the keyboard.
  const button = {
    type: "submit" as const,
    name: "status",
    "aria-disabled": pending,
    className: pending ? styles.pending : "",
    onClick: (event: MouseEvent) => pending && event.preventDefault(),
  };
  const [first, ...rest] = incident.moves.filter((status) => status !== "closed");

  return (
    <div className={styles.page}>
      <header className={styles.stack}>
        <p className={styles.muted}><Link href="/incidents">Incidents</Link> / #{incident.number}</p>
        <h1 className={styles.outside}>{incident.title}</h1>
        <p className={styles.badges}>
          <SeverityBadge severity={incident.severity} />
          <span className={`${styles.muted} ${styles.outside}`}>{incident.project.name} · {incident.service}</span>
        </p>
        <ExportReport incidentId={incident.id} report={report} />
      </header>

      <div className={styles.columns}>
        {investigation}
        <div className={styles.side}>
          <Panel className={styles.stack} aria-labelledby="status">
            <h2 id="status" ref={heading} tabIndex={-1} className={styles.heading}>
              Status <StatusBadge status={incident.status} />
            </h2>
            <dl className={styles.facts}>
              <div><dt>Rule broken</dt><dd>{incident.rule}</dd></div>
              <div><dt>Opened</dt><dd><Time at={incident.openedAt} /></dd></div>
              {incident.resolvedAt && <div><dt>Resolved</dt><dd><Time at={incident.resolvedAt} /></dd></div>}
              {incident.closedAt && <div><dt>Closed</dt><dd><Time at={incident.closedAt} /></dd></div>}
              {incident.previous && (
                <div>
                  <dt>Same failure before</dt>
                  <dd><Link href={`/incidents/${incident.previous.id}`}>Incident #{incident.previous.number}</Link></dd>
                </div>
              )}
            </dl>
            <form action={change} className={styles.actions} aria-label="Change the status">
              <input type="hidden" name="expectedStatus" value={incident.status} />
              {first && <Button {...button} value={first}>{STATUS[first].action}</Button>}
              {rest.map((status) => (
                <Button {...button} key={status} value={status} variant="secondary">{STATUS[status].action}</Button>
              ))}
              {incident.moves.includes("closed") ? (
                <details key={incident.status} className={styles.close}>
                  <summary>Close…</summary>
                  <p>A closed incident cannot be reopened. If the failure returns, a new incident opens.</p>
                  <Button {...button} value="closed" variant="secondary">{STATUS.closed.action}</Button>
                </details>
              ) : (
                <p className={styles.muted}>Closed is final. If the failure returns, a new incident opens.</p>
              )}
              {/* Both always present and never hidden, so that screen readers announce what appears in them. */}
              <p role="status" className={styles.news}>{pending ? "Saving…" : news}</p>
              <div role="alert" className={styles.error}>
                {!pending && error && (
                  <p>
                    {error} {active && <Link href={`/incidents/${active.id}`}>Open incident #{active.number}</Link>}
                    {ended && <Link href="/">Go to the start page</Link>}
                  </p>
                )}
              </div>
              {retry && <Button {...button} value={retry} variant="secondary">Try again</Button>}
            </form>
          </Panel>
          {changes}
        </div>

        <div className={styles.main}>
          <Panel className={styles.stack} aria-labelledby="timeline">
            <h2 id="timeline" className={styles.heading}>Timeline</h2>
            <ol className={styles.timeline}>
              {incident.timeline.items.map((event) => (
                <li key={event.seq}>
                  <p>{describeEvent(event)}</p>
                  <p className={styles.muted}><Time at={event.at} /></p>
                </li>
              ))}
            </ol>
            {incident.timeline.total > incident.timeline.items.length && (
              <p className={styles.muted}>
                Only the latest {incident.timeline.items.length} of {incident.timeline.total} entries are shown.
              </p>
            )}
          </Panel>
          {logs}
        </div>
      </div>
    </div>
  );
}

async function changeStatus(id: string, last: Result, form: FormData): Promise<Result> {
  const status = form.get("status") as Status;
  try {
    const answer = await fetch(`/api/incidents/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status, expectedStatus: form.get("expectedStatus") }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await answer.json();
    if (answer.ok) return { reply: body, news: `Status changed to ${STATUS[status].label}.` };
    if (body.current) {
      const current = body.current as StatusConflict;
      return { reply: current, error: body.detail, active: current.activeIncident };
    }
    return { reply: last.reply, error: body.detail, ended: answer.status === 401, ...(answer.status >= 500 && { retry: status }) };
  } catch {
    // The change may have been saved. Trying again is safe: it carries the status the person saw.
    return {
      reply: last.reply,
      error: "OpsPilot did not answer, so the change may not be saved. Check your connection.",
      retry: status,
    };
  }
}
