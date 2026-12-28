import { Time } from "@/components/incidents/badges";
import { Panel } from "@/components/ui/panel";
import type { EarlierResult } from "@/server/evidence/workbench";
import { Findings } from "./findings";
import styles from "./investigation.module.css";
import { Notices } from "./notices";

/** The current findings, while the latest investigation has none of its own. */
export function EarlierFindings({ createdAt, result }: EarlierResult) {
  return (
    <Panel className={styles.panel} aria-labelledby="earlier">
      <h2 id="earlier" className={styles.heading}>Findings of an earlier investigation</h2>
      <p className={styles.muted}>
        Started <Time at={createdAt} />. These count until the investigation above has findings of its own, also for your questions.
      </p>
      <Notices notices={result.notices} partial={result.partial} />
      <Findings findings={result.findings} evidence={result.evidence} />
    </Panel>
  );
}
