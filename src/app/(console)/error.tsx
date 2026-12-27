"use client";

import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import styles from "./error.module.css";

export default function ConsoleError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => console.error(error), [error]);
  return (
    <div role="alert" className={styles.error}>
      <h1>This screen could not load</h1>
      <p>OpsPilot may be unavailable for a moment. Your data is safe.</p>
      <p><Button onClick={retry}>Try again</Button></p>
    </div>
  );
}
