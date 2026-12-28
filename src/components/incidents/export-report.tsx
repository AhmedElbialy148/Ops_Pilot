"use client";

import Link from "next/link";
import { useActionState, useEffect, useState, type MouseEvent } from "react";
import { Button } from "@/components/ui/button";
import type { ReportState } from "@/server/reports/data";
import styles from "./incidents.module.css";

type Result = { news?: string; error?: string; ended?: boolean };

/** How often to look whether the active investigation has saved its findings. */
const LOOK_MS = 3_000;

/** Downloads the report of an incident. Becomes available by itself when the active investigation saves its findings. */
export function ExportReport({ incidentId, report }: { incidentId: string; report: ReportState }) {
  const saved = useSavedFindings(report);
  const ready = report.ready || saved;
  // A form action, so a click made before the page is interactive is not lost.
  const [{ news, error, ended }, save, pending] = useActionState(() => download(incidentId), {} as Result);
  const off = pending || !ready;
  return (
    <form action={save} className={styles.export} aria-label="Export">
      {/* Not `disabled`, which would take the focus away from someone using the keyboard. */}
      <Button
        type="submit" variant="secondary" aria-disabled={off} aria-describedby="export-note"
        className={pending ? styles.pending : off ? styles.off : ""}
        onClick={(event: MouseEvent) => off && event.preventDefault()}
      >
        Export report
      </Button>
      {/* Both always present, so that screen readers announce what appears in them. */}
      <p role="status" id="export-note" className={styles.muted}>
        {pending ? "Preparing the report…"
          : !ready ? "You can export a report once an investigation has saved its findings."
          : news ?? (saved && !report.ready && !error ? "The report can be exported now." : "")}
      </p>
      <div role="alert" className={styles.error}>
        {!pending && error && <p>{error} {ended && <Link href="/">Go to the start page</Link>}</p>}
      </div>
    </form>
  );
}

/** Whether the active run of `report` has saved findings since the page was loaded. */
function useSavedFindings({ ready, activeRunId }: ReportState): boolean {
  const [saved, setSaved] = useState(false);
  const runId = ready || saved ? null : activeRunId;
  useEffect(() => {
    if (!runId) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => {
      if (!left) timer = setTimeout(look, LOOK_MS);
    };
    const look = async () => {
      try {
        const reply = await fetch(`/api/runs/${runId}`, { signal: AbortSignal.timeout(15_000) });
        // The demo has ended or the incident is gone. The rest of the page says so.
        if (reply.status === 401 || reply.status === 404) return;
        const { findings, status } = await reply.json();
        if (left) return;
        if (findings?.length) return setSaved(true);
        if (reply.ok && status !== "queued" && status !== "running") return;
      } catch {
        // No connection for now.
      }
      again();
    };
    again();
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [runId]);
  return saved;
}

async function download(incidentId: string): Promise<Result> {
  try {
    const reply = await fetch(`/api/incidents/${incidentId}/report.md`, { signal: AbortSignal.timeout(30_000) });
    if (!reply.ok) return { error: (await reply.json()).detail, ended: reply.status === 401 };
    if (!reply.headers.get("content-type")?.startsWith("text/markdown")) throw new Error("Not a report");
    const name = /filename="([\w.-]+)"/.exec(reply.headers.get("content-disposition") ?? "")?.[1] ?? "opspilot-incident.md";
    const address = URL.createObjectURL(await reply.blob());
    const link = Object.assign(document.createElement("a"), { href: address, download: name });
    link.click();
    // The browser may still be reading it.
    setTimeout(() => URL.revokeObjectURL(address), 60_000);
    return { news: `Exported as ${name}` };
  } catch {
    return { error: "OpsPilot did not answer. Check your connection and try again." };
  }
}
