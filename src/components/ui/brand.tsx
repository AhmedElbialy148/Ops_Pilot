import styles from "./ui.module.css";

export function Brand() {
  return (
    <span className={styles.brand}>
      <span aria-hidden="true" className={styles.mark}>◈</span> OPSPILOT
    </span>
  );
}
