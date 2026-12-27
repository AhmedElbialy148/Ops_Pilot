import { Panel } from "@/components/ui/panel";
import type { Session } from "@/server/auth/session";
import { workbench, type Workbench } from "@/server/evidence/workbench";
import { describe } from "@/server/http/problem";
import styles from "./investigation.module.css";
import { InvestigationPanel } from "./investigation-panel";

/** The investigation of one incident, from its state on the server. The rest of the page stays usable if it fails. */
export async function Investigation({ viewer, incidentId }: { viewer: Session; incidentId: string }) {
  let loaded: Workbench;
  try {
    loaded = await workbench(viewer, incidentId);
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "investigation_failed_to_load", error: describe(error) }));
    return (
      <Panel className={styles.panel} aria-labelledby="investigation">
        <h2 id="investigation" className={styles.heading}>Investigation</h2>
        <p>The investigation could not load. Reload the page to try again.</p>
      </Panel>
    );
  }
  return <InvestigationPanel incidentId={incidentId} loaded={loaded} />;
}
