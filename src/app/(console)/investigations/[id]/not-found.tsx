import Link from "next/link";
import styles from "@/components/incidents/incidents.module.css";

export default function InvestigationNotFound() {
  return (
    <div className={styles.empty}>
      <h1>Investigation not found</h1>
      <p>It does not exist, or it is not in your workspace.</p>
      <p><Link href="/investigations">Show all investigations</Link></p>
    </div>
  );
}
