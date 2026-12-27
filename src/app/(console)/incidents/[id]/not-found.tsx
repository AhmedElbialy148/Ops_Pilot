import Link from "next/link";
import styles from "@/components/incidents/incidents.module.css";

export default function IncidentNotFound() {
  return (
    <div className={styles.empty}>
      <h1>Incident not found</h1>
      <p>It does not exist, or it is not in your workspace.</p>
      <p><Link href="/incidents">Show all incidents</Link></p>
    </div>
  );
}
