import type { ComponentProps } from "react";
import styles from "./ui.module.css";

export function Panel({ className = "", ...props }: ComponentProps<"section">) {
  return <section className={`${styles.panel} ${className}`} {...props} />;
}
