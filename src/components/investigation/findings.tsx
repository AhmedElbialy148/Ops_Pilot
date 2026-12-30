"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import type { RunResult } from "@/server/evidence/workbench";
import type { Finding } from "@/server/runs/run";
import { EvidencePanel } from "./evidence-panel";
import styles from "./investigation.module.css";
import { describeCause, EVIDENCE_KIND, isCauseKnown, NOT_KNOWN, QUALIFIER } from "./words";

// The text of a finding was written by an AI, and evidence comes from outside. Both are only ever shown as text.

export function Findings({ findings, evidence }: Pick<RunResult, "findings" | "evidence">) {
  const [open, setOpen] = useState<string | null>(null);
  const cited = (finding: Finding, relation: "supports" | "contradicts") => {
    const ids = finding.citations.filter((citation) => citation.relation === relation).map(({ evidenceId }) => evidenceId);
    return evidence.filter(({ id }) => ids.includes(id));
  };
  const known = isCauseKnown(findings);
  const [one, more] = known ? ["Likely cause", "Likely causes"] : ["Possible cause", "Possible causes"];
  return (
    <div className={styles.findings}>
      <h3 className={styles.subheading}>{findings.length === 1 ? one : `${more}, the most likely first`}</h3>
      {!known && <p>{NOT_KNOWN} Use &quot;Check next&quot; to find out more.</p>}
      {findings.map((finding) => {
        const { id, title, component, causeCategory, qualifier, explanation, nextCheck } = finding;
        return (
          <article key={id} className={styles.finding} aria-labelledby={`finding-${id}`}>
            <h4 id={`finding-${id}`} className={styles.outside}>{title}</h4>
            <dl className={styles.facts}>
              <div><dt>Component</dt><dd className={styles.outside}>{component}</dd></div>
              <div><dt>Kind of cause</dt><dd>{describeCause(causeCategory)}</dd></div>
              <div><dt>Support</dt><dd><Badge tone={QUALIFIER[qualifier].tone}>{QUALIFIER[qualifier].label}</Badge></dd></div>
            </dl>
            <p className={styles.outside}>{explanation}</p>
            <Citations name="Supporting evidence" items={cited(finding, "supports")} onOpen={setOpen} />
            <Citations name="Contradicting evidence" items={cited(finding, "contradicts")} onOpen={setOpen} />
            <div>
              <h5>Check next</h5>
              <p className={styles.outside}>{nextCheck}</p>
            </div>
          </article>
        );
      })}
      {open && <EvidencePanel key={open} id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

export function Citations({ name, items, onOpen }: { name: string; items: RunResult["evidence"]; onOpen: (id: string) => void }) {
  return (
    <div>
      <h5>{name}</h5>
      {items.length === 0 ? <p className={styles.muted}>None found.</p> : (
        <ul className={styles.citations} aria-label={name}>
          {items.map(({ id, label, kind, locator }) => (
            <li key={id}>
              <button type="button" aria-haspopup="dialog" className={styles.citation} onClick={() => onOpen(id)}>
                <strong>{label}</strong> {EVIDENCE_KIND[kind]}: <span className={styles.outside}>{locator}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
