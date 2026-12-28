"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import shared from "@/components/incidents/incidents.module.css";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import type { Ticket } from "@/server/tickets/ticket";
import { TICKET_STATUSES, type TicketStatus } from "@/server/tickets/vocabulary";
import { sendChange, type Answer } from "./send";
import styles from "./tickets.module.css";
import { useLeaveGuard } from "./use-leave-guard";
import { TICKET_STATUS } from "./words";

type Draft = { title: string; body: string; /** The copy that was opened for editing. */ base: Ticket };
type Field = "title" | "body";
type Message = { part: "status" | "text"; news?: string; error?: string; fields?: Partial<Record<Field, string>> };

const SILENT = "OpsPilot did not answer, so the change may not be saved. Check your connection and try again.";
const label = (status: TicketStatus) => TICKET_STATUS[status].label;

/** The page of one ticket. `origin` tells where it comes from. */
export function TicketView({ initial, origin }: { initial: Ticket; origin: ReactNode }) {
  const router = useRouter();
  const [reply, setReply] = useState(initial);
  // Whichever copy is newer: that of the last reply or that of the page.
  const ticket = reply.version > initial.version ? reply : initial;
  const [draft, setDraft] = useState<Draft | null>(null);
  /** The newer copy that stands in the way of the draft. */
  const [conflict, setConflict] = useState<Ticket | null>(null);
  const [busy, setBusy] = useState<Message["part"] | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [ended, setEnded] = useState(false);
  useLeaveGuard(draft !== null && (draft.title !== draft.base.title || draft.body !== draft.base.body));

  // What was pressed is gone after a change, so the focus goes to what replaced it.
  const page = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<{ on: string } | null>(null);
  useEffect(() => {
    if (focus) page.current?.querySelector<HTMLElement>(focus.on)?.focus();
  }, [focus]);

  /** Sends a change and deals with the answers that mean the same for the status and the text. */
  async function send(part: Message["part"], change: Parameters<typeof sendChange>[1]): Promise<Answer> {
    setBusy(part);
    setMessage(null);
    const answer = await sendChange(ticket.id, change);
    setBusy(null);
    if (answer.kind === "saved" || answer.kind === "conflict") {
      setReply((last) => (answer.ticket.version > last.version ? answer.ticket : last));
      // Other screens kept by the browser, such as the board behind Back, still show the old copy.
      router.refresh();
    } else if (answer.kind === "ended") {
      setEnded(true);
      setMessage({ part, error: answer.detail });
    } else {
      setMessage({ part, error: answer.kind === "lost" ? SILENT : answer.kind === "gone" ? "This ticket does not exist any more." : answer.detail });
    }
    return answer;
  }

  async function changeStatus(status: TicketStatus) {
    const { version } = ticket;
    const answer = await send("status", { version, status });
    if (answer.kind === "saved" || (answer.kind === "conflict" && answer.ticket.status === status)) {
      setMessage({ part: "status", news: `Status changed to ${label(status)}.` });
    } else if (answer.kind === "conflict") {
      setMessage({ part: "status", error: `This ticket was changed elsewhere, so its status was not changed. It is now ${label(answer.ticket.status)}.` });
    } else return;
    // A text that is being edited was based on the same copy, and this change did not touch it.
    if (answer.kind === "saved") setDraft((last) => last && (last.base.version === version ? { ...last, base: answer.ticket } : last));
    setFocus({ on: "#status" });
  }

  async function save(draft: Draft, base: Ticket) {
    const { title, body } = draft;
    const answer = await send("text", { version: base.version, title, body });
    const stored = answer.kind === "saved" || answer.kind === "conflict" ? answer.ticket : null;
    // After a lost reply, the text can already be saved.
    if (stored && (answer.kind === "saved" || (stored.title === title.trim() && stored.body === body))) {
      setDraft(null);
      setConflict(null);
      setMessage({ part: "text", news: "Changes saved." });
      setFocus({ on: "#edit" });
    } else if (stored) {
      setConflict(stored);
      setFocus({ on: "#conflict" });
    } else if (answer.kind === "refused") {
      const fields: Message["fields"] = {};
      for (const { field, message } of answer.errors) if (field === "title" || field === "body") fields[field] ??= message;
      setMessage({ part: "text", error: Object.keys(fields).length ? undefined : answer.detail, fields });
      setFocus({ on: fields.title ? "#title" : fields.body ? "#body" : "#save" });
    }
  }

  function discard() {
    setDraft(null);
    setConflict(null);
    setMessage(null);
    setFocus({ on: "#edit" });
  }

  const said = (part: Message["part"]) => (message?.part === part ? message : null);
  const wrong = said("text")?.fields ?? {};
  // Not `disabled`, which would take the focus away from someone using the keyboard.
  const waiting = { "aria-disabled": busy !== null, className: busy ? styles.pending : "" };
  const start = <Link href="/">Go to the start page</Link>;
  const field = (name: Field) => ({
    id: name, name, value: draft?.[name] ?? "", "aria-invalid": wrong[name] !== undefined, "aria-describedby": `${name}-problem`,
    onChange: ({ target }: { target: { value: string } }) => setDraft((last) => last && { ...last, [name]: target.value }),
  });
  const problem = (name: Field) => <p id={`${name}-problem`} className={shared.error}>{wrong[name]}</p>;

  return (
    <div className={shared.page} ref={page}>
      <header className={shared.stack}>
        <p className={shared.muted}><Link href="/tickets">Tickets</Link> / #{ticket.number}</p>
        <h1 className={shared.outside}>{ticket.title}</h1>
      </header>

      <div className={shared.columns}>
        <Panel className={shared.stack} aria-labelledby="text">
          <h2 id="text" className={shared.heading}>{draft ? "Edit the ticket" : "Description"}</h2>
          {!draft && <p className={`${styles.body} ${shared.outside}`}>{ticket.body}</p>}
          {conflict && draft && (
            <div id="conflict" tabIndex={-1} role="group" aria-labelledby="conflict-title" className={styles.conflict}>
              <h3 id="conflict-title" className={shared.heading}>This ticket was changed elsewhere</h3>
              <p>Your text is not saved yet. This is what changed since you opened it:</p>
              <Changes from={draft.base} to={conflict} />
              <div className={styles.actions}>
                <Button {...waiting} onClick={() => !busy && void save(draft, conflict)}>Save my text</Button>
                <Button {...waiting} variant="secondary" onClick={() => !busy && discard()}>Discard my text</Button>
              </div>
            </div>
          )}
          {draft && (
            // The server checks the text, so that there is one place that knows the rules.
            <form noValidate className={styles.form} aria-label="Edit the ticket" onSubmit={(event: FormEvent) => {
              event.preventDefault();
              if (!busy) void save(draft, conflict ?? draft.base);
            }}>
              <label htmlFor="title">Title</label>
              <input type="text" autoComplete="off" {...field("title")} />
              {problem("title")}
              <label htmlFor="body">Description</label>
              <textarea rows={14} {...field("body")} />
              {problem("body")}
              {!conflict && (
                <div className={styles.actions}>
                  <Button {...waiting} id="save" type="submit">Save</Button>
                  <Button {...waiting} variant="secondary" onClick={() => !busy && discard()}>Cancel</Button>
                </div>
              )}
            </form>
          )}
          {/* Both always present, so that screen readers announce what appears in them. */}
          <p role="status" className={shared.news}>{busy === "text" ? "Saving…" : said("text")?.news}</p>
          <div role="alert" className={shared.error}>
            {said("text")?.error && <p>{said("text")!.error} {ended && start}</p>}
          </div>
          {!draft && !ended && (
            <div className={styles.actions}>
              <Button id="edit" variant="secondary" onClick={() => {
                setDraft({ title: ticket.title, body: ticket.body, base: ticket });
                setMessage(null);
                setFocus({ on: "#title" });
              }}>
                Edit
              </Button>
            </div>
          )}
        </Panel>

        <div className={shared.side}>
          <Panel className={shared.stack} aria-labelledby="status">
            <h2 id="status" tabIndex={-1} className={shared.heading}>
              Status <Badge tone={TICKET_STATUS[ticket.status].tone}>{label(ticket.status)}</Badge>
            </h2>
            {!ended && (
              <div role="group" aria-label="Change the status" className={styles.actions}>
                {TICKET_STATUSES.filter((status) => status !== ticket.status).map((status) => (
                  <Button {...waiting} key={status} variant="secondary" onClick={() => !busy && void changeStatus(status)}>Move to {label(status)}</Button>
                ))}
              </div>
            )}
            <p role="status" className={shared.news}>{busy === "status" ? "Saving…" : said("status")?.news}</p>
            <div role="alert" className={shared.error}>
              {said("status")?.error && <p>{said("status")!.error} {ended && start}</p>}
            </div>
          </Panel>
          {origin}
        </div>
      </div>
    </div>
  );
}

function Changes({ from, to }: { from: Ticket; to: Ticket }) {
  const moved = from.status !== to.status, renamed = from.title !== to.title, rewritten = from.body !== to.body;
  return (
    <>
      {moved && <p>Status: {label(from.status)} → {label(to.status)}</p>}
      {renamed && <p className={shared.outside}>New title: {to.title}</p>}
      {rewritten && <><p>New description:</p><p className={`${styles.body} ${shared.outside}`}>{to.body}</p></>}
      {!moved && !renamed && !rewritten && <p>Only its place on the board.</p>}
      {(renamed || rewritten) && <p>Saving your text replaces the title and the description.</p>}
    </>
  );
}
