"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Time } from "@/components/incidents/badges";
import { Button } from "@/components/ui/button";
import type { SavedEvidence } from "@/server/evidence/evidence";
import styles from "./investigation.module.css";
import { EVIDENCE_KIND } from "./words";

type State = { item?: SavedEvidence; error?: string; ended?: boolean };

async function read(id: string): Promise<State> {
  try {
    const reply = await fetch(`/api/evidence/${id}`, { signal: AbortSignal.timeout(15_000) });
    const body = await reply.json();
    return reply.ok ? { item: body } : { error: body.detail, ended: reply.status === 401 };
  } catch {
    return { error: "The evidence could not load. Check your connection." };
  }
}

/** One saved piece of evidence, exactly as it was stored. Closing gives the focus back to the citation. */
export function EvidencePanel({ id, onClose }: { id: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [{ item, error, ended }, setState] = useState<State>({});

  useEffect(() => {
    // The browser keeps the focus inside, closes on Escape, and gives the focus back.
    if (!dialog.current?.open) dialog.current?.showModal();
    void read(id).then(setState);
  }, [id]);

  const close = () => dialog.current?.close();
  // The part before the first " / " names where it came from, such as a service or a document.
  const [source, ...location] = item?.locator.split(" / ") ?? [];
  return (
    <dialog
      ref={dialog} className={styles.dialog} aria-labelledby="evidence" onClose={onClose}
      // The dialog itself is hit only outside its content.
      onClick={(event) => event.target === event.currentTarget && close()}
    >
      <div className={styles.sheet}>
        <div className={styles.top}>
          <h2 id="evidence" className={styles.heading}>Evidence {item?.label}</h2>
          <Button variant="secondary" onClick={close}>Close</Button>
        </div>
        <p role="status" className={styles.muted}>{!item && !error && "Loading evidence…"}</p>
        <div role="alert" className={styles.error}>
          {error && <p>{error} {ended && <Link href="/">Go to the start page</Link>}</p>}
        </div>
        {error && !ended && <div><Button variant="secondary" onClick={() => { setState({}); void read(id).then(setState); }}>Try again</Button></div>}
        {item && (
          <>
            <dl className={styles.facts}>
              <div><dt>Kind</dt><dd>{EVIDENCE_KIND[item.kind]}</dd></div>
              <div><dt>Source</dt><dd className={styles.outside}>{source}</dd></div>
              {location.length > 0 && <div><dt>Location</dt><dd className={styles.outside}>{location.join(" / ")}</dd></div>}
              <div><dt>Time</dt><dd>{item.occurredAt ? <Time at={item.occurredAt} /> : "Not dated"}</dd></div>
            </dl>
            <h3 className={styles.subheading}>Saved text</h3>
            {/* Focusable, so that the keyboard can scroll it. */}
            <pre className={styles.snapshot} role="region" aria-label="Saved text" tabIndex={0}>{item.snapshot}</pre>
          </>
        )}
      </div>
    </dialog>
  );
}
