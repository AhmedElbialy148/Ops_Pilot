import { Brand } from "@/components/ui/brand";
import styles from "./page.module.css";

export default function LandingPage() {
  return (
    <main className={styles.page}>
      <Brand />
      <h1>From an alert to a cause you can check.</h1>
      <p className={styles.lead}>
        OpsPilot spots failures in application logs, investigates them with AI, and links every claim to its evidence.
        Nothing is created until a person approves it.
      </p>
    </main>
  );
}
