"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Time } from "@/components/incidents/badges";
import shared from "@/components/incidents/incidents.module.css";
import { Problem, Submit } from "@/components/integrations/parts";
import type { Refusal } from "@/components/integrations/send";
import { Badge } from "@/components/ui/badge";
import { Panel } from "@/components/ui/panel";
import type { DocumentItem } from "@/server/knowledge/documents";
import { MAX_DOCUMENTS, MAX_FILE_BYTES } from "@/server/knowledge/vocabulary";
import styles from "./documents.module.css";
import { send } from "./send";

const POLL_MS = 2_000;
const HEADING = "own-documents";

const STATUS = {
  processing: { label: "Processing", tone: "neutral" },
  ready: { label: "Searchable", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
} as const;

const endOf = ({ title, status }: DocumentItem) =>
  status === "ready" ? `${title} can be searched now.` : `${title} could not be processed.`;

/** The owner's documents. The list is read again while one of them is being processed. */
export function OwnDocuments({ loaded }: { loaded: DocumentItem[] }) {
  const [documents, setDocuments] = useState(loaded);
  const [news, setNews] = useState("");
  const [lost, setLost] = useState<Partial<Refusal>>({});
  const known = useRef(loaded);

  const show = useCallback((next: DocumentItem[]) => {
    const waiting = new Set(known.current.filter(({ status }) => status === "processing").map(({ id }) => id));
    const ended = next.filter(({ id, status }) => waiting.has(id) && status !== "processing");
    if (ended.length > 0) setNews(ended.map(endOf).join(" "));
    known.current = next;
    setDocuments(next);
  }, []);

  const reload = useCallback(async () => {
    const answer = await send<{ items: DocumentItem[] }>("GET");
    if ("error" in answer) return setLost(answer);
    setLost({});
    show(answer.body.items.filter(({ library }) => !library));
  }, [show]);

  const processing = documents.some(({ status }) => status === "processing");
  useEffect(() => {
    if (!processing || lost.ended) return;
    // Asks again after each answer, also when nothing has changed.
    let timer = setTimeout(async function again() {
      await reload();
      timer = setTimeout(again, POLL_MS);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [processing, lost.ended, reload]);

  return (
    <Panel className={shared.stack} aria-labelledby={HEADING}>
      <h2 id={HEADING} tabIndex={-1} className={shared.heading}>Your documents</h2>
      <Upload onUploaded={(added) => {
        setNews(`${added.title} was uploaded and is being processed.`);
        show([added, ...known.current]);
      }} />
      <p role="status" className={styles.news}>{news}</p>
      <Problem {...lost} />
      {documents.length === 0 ? <p>You have not added a document yet.</p> : (
        <ul className={styles.list} aria-label="Your documents">
          {documents.map((document) => (
            <Document key={document.id} document={document} onChanged={async (message) => {
              setNews(message);
              await reload();
            }} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

function Upload({ onUploaded }: { onUploaded: (added: DocumentItem) => void }) {
  const [refusal, setRefusal] = useState<Partial<Refusal>>({});
  const [pending, setPending] = useState(false);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const file = new FormData(form).get("file");
    if (pending) return;
    if (!(file instanceof File) || !file.name) return setRefusal({ error: "Choose a file first." });
    if (file.size > MAX_FILE_BYTES) return setRefusal({ error: "This file is larger than 4 MB." });
    setPending(true);
    setRefusal({});
    const answer = await send<DocumentItem>("POST", `?${new URLSearchParams({ name: file.name })}`, file);
    setPending(false);
    if ("error" in answer) return setRefusal(answer);
    form.reset();
    onUploaded(answer.body);
  }

  return (
    <form onSubmit={upload} className={styles.upload} aria-label="Add a document">
      <p id="upload-consent" className={styles.warning}>
        <strong>The text of the file is sent to Google</strong>, which turns it into numbers for the search by meaning. AI
        investigations also send it matching passages. On the free tier, Google may use what it receives to improve its products, and
        people may read it. What was sent cannot be taken back. Do not upload secrets or personal data.
      </p>
      <label htmlFor="upload-file">Markdown file or PDF with text</label>
      <input id="upload-file" name="file" type="file" accept=".md,.markdown,.pdf,text/markdown,application/pdf" aria-describedby="upload-limits upload-consent" />
      <p id="upload-limits" className={shared.muted}>Up to 4 MB and 200 pages. Scanned PDFs have no text to search. You can keep {MAX_DOCUMENTS} documents.</p>
      <Problem {...refusal} />
      <div><Submit pending={pending} busy="Uploading…">Upload</Submit></div>
    </form>
  );
}

function Document({ document: { id, title, fileName, status, failure, createdAt }, onChanged }: {
  document: DocumentItem; onChanged: (news: string) => Promise<void>;
}) {
  const [refusal, setRefusal] = useState<Partial<Refusal>>({});
  const [pending, setPending] = useState(false);

  async function change(method: "POST" | "DELETE", path: string, news: string) {
    setPending(true);
    setRefusal({});
    const answer = await send<DocumentItem | null>(method, path);
    setPending(false);
    if ("error" in answer) return setRefusal(answer);
    // The button that was used is about to disappear, and the focus with it.
    window.document.getElementById(HEADING)?.focus();
    await onChanged(news);
  }

  return (
    <li className={styles.document} aria-labelledby={`document-${id}`}>
      <div className={shared.top}>
        <h3 id={`document-${id}`} className={`${styles.title} ${shared.outside}`}>{title}</h3>
        <Badge tone={STATUS[status].tone}>{STATUS[status].label}</Badge>
      </div>
      <p className={`${shared.muted} ${shared.outside}`}>{fileName} · added <Time at={createdAt} /></p>
      {failure && <p className={styles.failure}>{failure.text}</p>}
      <Problem {...refusal} />
      {failure?.again && (
        <div>
          <Submit type="button" variant="secondary" pending={pending} busy="Working…" aria-label={`Try again: ${title}`}
            onClick={() => !pending && change("POST", `/${id}/retry`, `${title} is being processed again.`)}>
            Try again
          </Submit>
        </div>
      )}
      <details className={styles.delete}>
        <summary aria-label={`Delete ${title}`}>Delete</summary>
        <div className={shared.stack}>
          <p>This deletes the file and removes it from the search. Evidence that an investigation has saved stays. It cannot be undone.</p>
          <div>
            <Submit type="button" variant="secondary" pending={pending} busy="Deleting…"
              onClick={() => !pending && change("DELETE", `/${id}`, `${title} was deleted.`)}>
              Delete document
            </Submit>
          </div>
        </div>
      </details>
    </li>
  );
}
