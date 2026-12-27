import type { RunResult } from "@/server/evidence/workbench";
import styles from "./investigation.module.css";
import { describeNotice } from "./words";

type Props = { notices: Pick<RunResult["notices"][number], "message">[]; partial?: boolean };

/** What the reader must know about a result. */
export function Notices({ notices, partial }: Props) {
  if (notices.length === 0 && !partial) return null;
  return (
    <div className={styles.notices}>
      {partial && <h3 className={styles.subheading}>Some evidence is missing</h3>}
      <ul aria-label="Notices">
        {notices.map(({ message }) => <li key={message} className={styles.outside}>{describeNotice(message)}</li>)}
      </ul>
    </div>
  );
}
