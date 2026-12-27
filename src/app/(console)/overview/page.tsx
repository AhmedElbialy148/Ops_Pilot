import type { Metadata } from "next";
import { Panel } from "@/components/ui/panel";
import { requirePageSession } from "@/server/auth/session";
import styles from "./overview.module.css";

export const metadata: Metadata = { title: "Command center" };

export default async function OverviewPage() {
  const { role } = await requirePageSession();
  return (
    <div className={styles.page}>
      <h1>Command center</h1>
      <Panel>
        <h2 className={styles.title}>Your workspace is ready</h2>
        <p>
          {role === "guest"
            ? "It is private to this browser and contains only demo data. Incidents will appear here."
            : "Incidents will appear here."}
        </p>
      </Panel>
    </div>
  );
}
