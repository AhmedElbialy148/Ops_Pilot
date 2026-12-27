import type { ReactNode } from "react";
import styles from "./ui.module.css";

export type Tone = "neutral" | "danger" | "warning" | "success";

/** Always carries text: color alone never conveys a state. */
export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`${styles.badge} ${styles[tone]}`}>{children}</span>;
}
