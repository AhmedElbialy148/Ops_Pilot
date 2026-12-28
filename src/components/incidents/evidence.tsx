import { Panel } from "@/components/ui/panel";
import { describe } from "@/server/http/problem";
import type { ChangeLine, Evidence } from "@/server/incidents/incident";
import { Time } from "./badges";
import styles from "./incidents.module.css";

// Text here comes from the monitored app and may be hostile. It is only ever shown as text, addresses included.

/** Null when it could not be read. The status and timeline on the same page must stay usable. */
async function read(evidence: Promise<Evidence>): Promise<Evidence | null> {
  try {
    return await evidence;
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "incident_evidence_failed", error: describe(error) }));
    return null;
  }
}

const Failed = ({ what }: { what: string }) => <p>The {what} could not load. Reload the page to try again.</p>;

export async function Logs({ service, evidence }: { service: string; evidence: Promise<Evidence> }) {
  const found = await read(evidence);
  const { items, truncated } = found?.logs ?? { items: [], truncated: false };
  return (
    <Panel className={styles.stack} aria-labelledby="logs">
      <h2 id="logs" className={styles.heading}>Logs around the opening</h2>
      <p className={`${styles.muted} ${styles.outside}`}>From {service}, oldest first. Times are the app’s own, in UTC.</p>
      {!found ? <Failed what="logs" /> : items.length === 0 ? <p>No logs are from around the time when the incident opened.</p> : (
        // Focusable, so that the keyboard can scroll it.
        <div className={styles.logs} role="region" aria-label="Log lines" tabIndex={0}>
          <ol>
            {items.map(({ id, at, level, message, messageCut }) => (
              <li key={id} data-level={level}>
                <Time at={at} seconds /> <span className={styles.level}>{level}</span>{" "}
                <span className={styles.outside}>{message}</span>
                {messageCut && <span className={styles.muted}> … (shortened)</span>}
              </li>
            ))}
          </ol>
        </div>
      )}
      {truncated && (
        <p className={styles.muted}>There are more. Only the {items.length} closest to the opening are shown.</p>
      )}
    </Panel>
  );
}

const KIND: Record<string, string> = { deploy: "Deployment", config: "Settings", migration: "Database change", other: "Other" };

export async function Changes({ evidence }: { evidence: Promise<Evidence> }) {
  const found = await read(evidence);
  const { items, truncated } = found?.changes ?? { items: [], truncated: false };
  return (
    <Panel className={styles.stack} aria-labelledby="changes">
      <h2 id="changes" className={styles.heading}>Recent changes</h2>
      <p className={styles.muted}>In every service, from 24 hours before the incident opened. Times are in UTC.</p>
      {!found ? <Failed what="changes" /> : items.length === 0 ? <p>No changes were recorded.</p> : (
        <ul className={styles.changes}>
          {items.map((change) => <Change key={change.id} {...change} />)}
        </ul>
      )}
      {truncated && <p className={styles.muted}>There are more. Only the latest {items.length} are shown.</p>}
    </Panel>
  );
}

function Change({ at, service, kind, reference, summary, url }: ChangeLine) {
  return (
    <li>
      <p className={styles.outside}>{summary}</p>
      <p className={`${styles.muted} ${styles.outside}`}>
        <Time at={at} seconds /> · {KIND[kind] ?? kind} · {service} · {reference}
      </p>
      {url && <p className={`${styles.muted} ${styles.outside}`}>{url}</p>}
    </li>
  );
}
