"use client";

import Link from "next/link";
import { useActionState, useEffect, useRef, useState, type MouseEvent } from "react";
import { Time } from "@/components/incidents/badges";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { Approval } from "@/server/approvals/approval";
import type { Decided } from "@/server/approvals/decide";
import { MAX_REASON, MIN_REASON } from "@/server/approvals/vocabulary";
import styles from "./approvals.module.css";
import { APPROVAL_STATUS, describeOutcome } from "./words";

type Reply = {
  /** The proposal as the last reply described it. */
  approval?: Approval;
  error?: string;
  /** The reason was refused. */
  invalid?: boolean;
  /** The demo or the sign-in has ended, so nothing more can be done here. */
  ended?: boolean;
};

type Props = {
  approval: Approval;
  /** The number of the ticket, when an event told it before the approval did. */
  ticket?: number | null;
  /** What to say while the connection is lost. */
  connection?: string | null;
  ended?: boolean;
  /** The run goes on, because of this decision or an earlier one. */
  onDecided: () => void;
  /** The run is over without a decision. */
  onOver: () => Promise<unknown>;
  /** Where the proposal is not shown on its incident's page. */
  withIncident?: boolean;
  /** The run has not paused for the decision yet. */
  preparing?: boolean;
};

/** A proposed ticket with its exact text, and the decision about it. An AI wrote the text: it is only ever shown as text. */
export function ProposalCard({ approval: given, ticket, connection, ended = false, onDecided, onOver, withIncident, preparing }: Props) {
  const heading = useRef<HTMLHeadingElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [reason, setReason] = useState("");
  // A form action, so a click made before the page is interactive is not lost.
  const [reply, act, pending] = useActionState(async (last: Reply, form: FormData): Promise<Reply> => {
    const shown = last.approval ?? given;
    const next = await send(shown, form.get("decision") === "approve" ? "approve" : "deny", String(form.get("reason") ?? ""));
    const status = next.approval?.status;
    if (status === "approved" || status === "denied") onDecided();
    // If this fails, the reply is enough.
    if (status === "expired" || status === "cancelled") await onOver().catch(() => {});
    return { approval: last.approval, ...next };
  }, {});

  // A decided proposal never changes any more, so whatever says that it is decided is the newer copy.
  const approval = given.status === "pending" && reply.approval ? reply.approval : given;
  const { id, status, title, body, decision } = approval;
  const number = approval.ticket?.number ?? ticket ?? null;
  const open = status === "pending" && !ended && !reply.ended;

  // The button that was pressed is gone, so the focus goes to the heading above what replaced it.
  const settled = reply.approval !== undefined && reply.approval.status !== "pending";
  useEffect(() => {
    if (settled) heading.current?.focus();
  }, [settled]);
  useEffect(() => {
    if (reply.invalid) box.current?.focus();
  }, [reply]);

  // Not `disabled`, which would take the focus away from someone using the keyboard.
  const button = {
    type: "submit" as const,
    name: "decision",
    "aria-disabled": pending,
    className: pending ? styles.pending : "",
    onClick: (event: MouseEvent) => pending && event.preventDefault(),
  };
  return (
    <section className={styles.card} aria-labelledby={`proposal-${id}`} data-status={status}>
      <h3 id={`proposal-${id}`} ref={heading} tabIndex={-1} className={styles.heading}>
        Proposed ticket <Badge tone={APPROVAL_STATUS[status].tone}>{APPROVAL_STATUS[status].label}</Badge>
      </h3>
      {withIncident && <IncidentLink {...approval.incident} />}
      <div className={styles.ticket}>
        <h4 className={styles.outside}>{title}</h4>
        <p className={`${styles.body} ${styles.outside}`}>{body}</p>
      </div>
      {open && <p>This will create a ticket in OpsPilot. Nothing is changed in the app.</p>}
      {decision && <DecisionLine status={status} decision={decision} />}
      {/* Both always present, so that screen readers announce what appears in them. */}
      <div role="status" className={styles.news}>
        <p>{pending ? "Saving your decision…" : open && preparing ? "Getting ready for your decision…" : <Outcome status={status} ticket={approval.ticket ?? (number === null ? null : { number })} />}</p>
        {connection && number === null && <p className={styles.warning}>{connection}</p>}
      </div>
      <div role="alert" id={`problem-${id}`} className={styles.error}>
        {!pending && reply.error && <p>{reply.error} {reply.ended && <Link href="/">Go to the start page</Link>}</p>}
      </div>
      {open && (
        <form action={act} className={styles.form} aria-label="Decide about this ticket">
          <label htmlFor={`reason-${id}`}>Reason</label>
          <textarea
            id={`reason-${id}`} name="reason" ref={box} rows={2} value={reason} aria-invalid={reply.invalid ?? false}
            aria-describedby={`hint-${id} problem-${id}`} onChange={(event) => setReason(event.target.value)}
          />
          <p id={`hint-${id}`} className={styles.muted}>Needed to deny, {MIN_REASON} to {MAX_REASON} characters. You can leave it empty to approve.</p>
          <div className={styles.actions}>
            <Button {...button} value="approve">Approve</Button>
            <Button {...button} value="deny" variant="secondary">Deny</Button>
            <span className={styles.muted}>Open until <Time at={approval.expiresAt} /></span>
          </div>
        </form>
      )}
    </section>
  );
}

export const IncidentLink = ({ id, number, title }: Approval["incident"]) => (
  <p className={styles.outside}><Link href={`/incidents/${id}`} prefetch={false}>Incident #{number}: {title}</Link></p>
);

/** What became of a proposal, with a link to its ticket. An event tells only the number, which works in the address too. */
export function Outcome({ status, ticket }: { status: Approval["status"]; ticket: { id?: string; number: number } | null }) {
  if (status !== "approved" || !ticket) return describeOutcome(status);
  return <><Link href={`/tickets/${ticket.id ?? ticket.number}`} prefetch={false}>Ticket #{ticket.number}</Link> was created.</>;
}

export function DecisionLine({ status, decision }: { status: Approval["status"]; decision: NonNullable<Approval["decision"]> }) {
  const { by, at, reason } = decision;
  return (
    <div>
      <p>{by} {status === "approved" ? "approved" : "denied"} this on <Time at={at} />.</p>
      {reason && <p className={`${styles.reason} ${styles.outside}`}>Reason: {reason}</p>}
    </div>
  );
}

async function send(approval: Approval, decision: "approve" | "deny", reason: string): Promise<Reply> {
  try {
    const text = reason.trim();
    const reply = await fetch(`/api/approvals/${approval.id}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision, payloadHash: approval.payloadHash, ...(text && { reason: text }) }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await reply.json();
    if (reply.ok) {
      const { status, decidedAt, reason: saved } = body as Decided;
      return { approval: { ...approval, status, decision: { by: "You", at: decidedAt, reason: saved } } };
    }
    if (body.current) return { approval: body.current, error: body.detail };
    return { error: body.errors?.[0]?.message ?? body.detail, invalid: reply.status === 422, ended: reply.status === 401 };
  } catch {
    // It may have been saved. Trying again is safe: the reply then says what was decided.
    return { error: "OpsPilot did not answer, so the decision may not be saved. Check your connection and try again." };
  }
}
