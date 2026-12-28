import { Time } from "@/components/incidents/badges";
import { Badge } from "@/components/ui/badge";
import type { Approval } from "@/server/approvals/approval";
import styles from "./approvals.module.css";
import { DecisionLine, IncidentLink, Outcome } from "./proposal-card";
import { APPROVAL_STATUS } from "./words";

/** A proposal that is settled. Its text is folded, because the list can be long. */
export function PastProposal({ approval }: { approval: Approval }) {
  const { id, status, title, body, createdAt, decision, incident, ticket } = approval;
  return (
    <section className={styles.card} aria-labelledby={`proposal-${id}`}>
      <h3 id={`proposal-${id}`} className={styles.heading}>
        <span className={styles.outside}>{title}</span> <Badge tone={APPROVAL_STATUS[status].tone}>{APPROVAL_STATUS[status].label}</Badge>
      </h3>
      <IncidentLink {...incident} />
      {decision && <DecisionLine status={status} decision={decision} />}
      <p><Outcome status={status} ticket={ticket} /></p>
      <details className={styles.text}>
        <summary>Show the full text</summary>
        <p className={`${styles.body} ${styles.outside}`}>{body}</p>
      </details>
      <p className={styles.muted}>Proposed <Time at={createdAt} /></p>
    </section>
  );
}
