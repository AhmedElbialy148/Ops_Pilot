import Link from "next/link";
import styles from "@/components/incidents/incidents.module.css";

export default function TicketNotFound() {
  return (
    <div className={styles.empty}>
      <h1>Ticket not found</h1>
      <p>It does not exist, or it is not in your workspace.</p>
      <p><Link href="/tickets">Show all tickets</Link></p>
    </div>
  );
}
