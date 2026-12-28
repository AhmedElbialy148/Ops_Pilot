import Link from "next/link";
import type { QueueItem } from "@/server/incidents/queue";
import { SeverityBadge, StatusBadge, Time } from "./badges";
import styles from "./incidents.module.css";

export function IncidentList({ items, label }: { items: QueueItem[]; label: string }) {
  return (
    <ul className={styles.list} aria-label={label}>
      {items.map((item) => (
        <li key={item.id} className={styles.row}>
          <span className={styles.severity}><SeverityBadge severity={item.severity} /></span>
          <span className={styles.what}>
            {/* Not prefetched: a full page of rows would send 50 requests. */}
            <Link className={styles.title} href={`/incidents/${item.id}`} prefetch={false}>{item.title}</Link>
            <span className={styles.muted}>#{item.number} · {item.project.name} · {item.service}</span>
          </span>
          <span className={styles.when}><Time at={item.openedAt} /></span>
          <span className={styles.status}><StatusBadge status={item.status} /></span>
        </li>
      ))}
    </ul>
  );
}
