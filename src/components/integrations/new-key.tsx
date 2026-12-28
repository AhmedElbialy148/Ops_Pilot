"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import styles from "./integrations.module.css";
import { Copyable } from "./parts";

/** The only time that a key is shown. It lives in this page's memory and is gone after a reload. */
export function NewKey({ name, newKey, onDone }: { name: string; newKey: string; onDone: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const address = window.location.origin;
  return (
    <div className={styles.key}>
      <h3 ref={heading} tabIndex={-1} className={styles.outside}>Key for {name}</h3>
      <p><strong>Copy it now.</strong> OpsPilot does not store the key, so it cannot show it again.</p>
      <Copyable label="Settings for your app" text={`OPSPILOT_URL=${address}\nOPSPILOT_KEY=${newKey}`} />
      <p>Keep the key on the server. Never put it in a web page, a mobile app or a repository.</p>
      <details>
        <summary>Send a first log</summary>
        <div className={styles.stack}>
          <p>From a Node.js app, with the file <code>examples/send-logs/opspilot.mjs</code> of the OpsPilot repository:</p>
          <Copyable label="Example for Node.js" text={NODE} />
          <p>Or from a terminal, after setting both values there:</p>
          <Copyable label="Example for a terminal" text={CURL} />
          <p>The guide <code>docs/guides/connect-an-app.md</code> has the rest, also for Next.js on Vercel.</p>
        </div>
      </details>
      <div><Button onClick={onDone}>I have copied the key</Button></div>
    </div>
  );
}

const NODE = `import { createLogSender } from "./opspilot.mjs";

const logs = createLogSender({ service: "web" });
logs.error("Payment failed", { orderId: 42 });`;

const CURL = `curl "$OPSPILOT_URL/api/ingest/v1/logs" \\
  -H "Authorization: Bearer $OPSPILOT_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"batchId":"test-'$(date +%s)'","logs":[{"timestamp":"'$(date -u +%Y-%m-%dT%H:%M:%SZ)'","level":"info","service":"web","message":"Hello OpsPilot"}]}'`;
