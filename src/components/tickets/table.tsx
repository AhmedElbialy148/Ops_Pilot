import Link from "next/link";
import { Time } from "@/components/incidents/badges";
import shared from "@/components/incidents/incidents.module.css";
import { Badge } from "@/components/ui/badge";
import type { TicketItem } from "@/server/tickets/list";
import styles from "./tickets.module.css";
import { TICKET_STATUS } from "./words";

/** The roles are written out, because the narrow layout is not a table for the browser any more. */
export function TicketTable({ items }: { items: TicketItem[] }) {
  return (
    <table role="table" className={styles.table} aria-label="Tickets">
      <thead role="rowgroup">
        <tr role="row">
          {["Number", "Title", "Status", "Incident", "Created"].map((name) => <th key={name} role="columnheader" scope="col">{name}</th>)}
        </tr>
      </thead>
      <tbody role="rowgroup">
        {items.map(({ id, number, title, excerpt, status, incident, createdAt }) => (
          <tr key={id} role="row">
            <td role="cell" className={shared.muted}>#{number}</td>
            <td role="cell" className={styles.what}>
              {/* Not prefetched: a full page of rows would send 50 requests. */}
              <p className={styles.name}><Link className={shared.outside} href={`/tickets/${id}`} prefetch={false}>{title}</Link></p>
              <p className={`${styles.excerpt} ${shared.outside}`}>{excerpt}</p>
            </td>
            <td role="cell" className={styles.short}><Badge tone={TICKET_STATUS[status].tone}>{TICKET_STATUS[status].label}</Badge></td>
            <td role="cell" className={styles.short}><Link href={`/incidents/${incident.id}`} prefetch={false}>Incident #{incident.number}</Link></td>
            <td role="cell" className={`${styles.short} ${shared.muted}`}><Time at={createdAt} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
