import type { ComponentProps } from "react";
import styles from "./ui.module.css";

type Props = ComponentProps<"button"> & { variant?: "primary" | "secondary" };

export function Button({ variant = "primary", type = "button", className = "", ...props }: Props) {
  return <button type={type} className={`${styles.button} ${styles[variant]} ${className}`} {...props} />;
}
