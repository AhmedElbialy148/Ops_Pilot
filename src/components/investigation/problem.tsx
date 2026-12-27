import Link from "next/link";
import styles from "./investigation.module.css";

/** Always present, so that screen readers announce what appears in it. */
export const Problem = ({ error, ended, id }: { error?: string; ended?: boolean; id?: string }) => (
  <div role="alert" id={id} className={styles.error}>
    {error && <p>{error} {ended && <Link href="/">Go to the start page</Link>}</p>}
  </div>
);
