import styles from "./investigation.module.css";
import type { Activity, Progress, StageState } from "./progress";
import { formatDuration } from "./words";

const STAGE: Record<StageState, string> = {
  waiting: "Waiting", running: "Running", decision: "Needs a decision", done: "Done", skipped: "Not needed", stopped: "Stopped",
};
const STATE: Record<Activity["state"], string> = {
  running: "Running", ok: "Done", failed: "Failed", refused: "Refused", stopped: "Stopped",
};

/** The diagram of the stages and the list of what was done, both from the stored events. */
export function Steps({ progress: { stages, activity } }: { progress: Progress }) {
  return (
    <div className={styles.steps}>
      <h3 className={styles.subheading}>Steps</h3>
      <ol className={styles.diagram} aria-label="Stages">
        {stages.map(({ name, state }, index) => (
          <li key={name} data-state={state} aria-current={state === "running" || state === "decision" ? "step" : undefined}>
            <span className={styles.stage}><span aria-hidden="true" className={styles.number}>{index + 1}</span> {name}</span>
            <span className={styles.state}>{STAGE[state]}</span>
          </li>
        ))}
      </ol>
      {activity.length > 0 && (
        <ol className={styles.activity} aria-label="Activity">
          {activity.map(({ seq, text, state, durationMs }) => (
            <li key={seq} data-state={state}>
              <span className={styles.state}>{STATE[state]}</span>
              <span className={styles.outside}>{text}</span>
              {durationMs !== undefined && <span className={styles.muted}>{formatDuration(durationMs)}</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
