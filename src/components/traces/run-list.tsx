import Link from "next/link";
import { Time } from "@/components/incidents/badges";
import shared from "@/components/incidents/incidents.module.css";
import { Badge } from "@/components/ui/badge";
import type { RunItem } from "@/server/traces/list";
import styles from "./traces.module.css";
import { describeDuration, formatCount, RUN_STATUS, totalTokens } from "./words";

export const RunStatusBadge = ({ status }: Pick<RunItem, "status">) => (
  <Badge tone={RUN_STATUS[status].tone}>{RUN_STATUS[status].label}</Badge>
);

export function RunList({ items }: { items: RunItem[] }) {
  return (
    <ul className={shared.list} aria-label="Investigations">
      {items.map((run) => (
        <li key={run.id} className={styles.row}>
          <span><RunStatusBadge status={run.status} /></span>
          <span className={styles.incident}>
            {/* Not prefetched: a full page of rows would send 50 requests. */}
            <Link className={shared.title} href={`/investigations/${run.id}`} prefetch={false}>{run.incident.title}</Link>
            <span className={shared.muted}>Incident #{run.incident.number}{run.question !== null && " · Question"}</span>
            {run.question !== null && <span className={styles.question}>{run.question}</span>}
          </span>
          <span className={styles.numbers}>
            <span>{run.startedAt ? <Time at={run.startedAt} /> : "Not started"}</span>
            {run.startedAt && <span>{describeDuration(run)}</span>}
          </span>
          <span className={styles.numbers}><Usage {...run.usage} /></span>
        </li>
      ))}
    </ul>
  );
}

function Usage(usage: RunItem["usage"]) {
  const { modelCalls } = usage;
  const { total, incomplete } = totalTokens(usage);
  return (
    <>
      <span>{modelCalls} model {modelCalls === 1 ? "call" : "calls"}</span>
      {modelCalls > 0 && (
        <span>{total === null ? "Tokens not reported" : `${formatCount(total)} tokens${incomplete ? ", incomplete" : ""}`}</span>
      )}
    </>
  );
}
