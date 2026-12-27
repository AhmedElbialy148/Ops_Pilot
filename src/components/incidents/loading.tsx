import { Panel } from "@/components/ui/panel";
import styles from "./incidents.module.css";

/** Shown while a part of a screen loads. */
export function Loading({ what }: { what: string }) {
  return (
    <Panel className={styles.stack}>
      <p role="status" className={styles.muted}>Loading {what}…</p>
      {[0, 1, 2].map((bar) => <div key={bar} aria-hidden="true" className={styles.bar} />)}
    </Panel>
  );
}
