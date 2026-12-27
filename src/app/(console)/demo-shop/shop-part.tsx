"use client";

import { useRouter } from "next/navigation";
import { useActionState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import type { Breakage, ShopIncident, ShopPart } from "@/server/demo-shop/shop";
import styles from "./demo-shop.module.css";

type Result = { breakage?: Breakage; error?: string };

export function ShopPartCard({ part }: { part: ShopPart }) {
  const router = useRouter();
  // A form action, so a click made before the page is interactive is not lost.
  const [{ breakage, error }, breakPart, pending] = useActionState(async (last: Result): Promise<Result> => {
    try {
      const reply = await fetch(`/api/demo-shop/scenarios/${part.key}`, { method: "POST" });
      if (!reply.ok) return { ...last, error: ((await reply.json()) as { detail: string }).detail };
      const next = (await reply.json()) as Breakage;
      // Updates the count at the top of the page.
      router.refresh();
      return { breakage: next };
    } catch {
      return { ...last, error: "The shop did not answer. Check your connection and try again." };
    }
  }, {});
  const incident = breakage?.incident ?? part.incident;

  return (
    <Panel className={styles.part} aria-labelledby={`part-${part.key}`} aria-busy={pending}>
      <div className={styles.heading}>
        <h3 id={`part-${part.key}`}>{part.name}</h3>
        <Badge tone={incident ? "danger" : "success"}>{incident ? "Failing" : "Working"}</Badge>
      </div>
      <p className={styles.service}>{part.service}</p>
      <p>{!incident && <span className={styles.muted}>When broken: </span>}{part.effect}</p>
      {breakage && (
        // Focusable, so that the keyboard can scroll it.
        <div className={styles.activity} role="region" aria-label={`${part.name}: latest errors`} tabIndex={0}>
          <ol key={breakage.activity[0]?.at}>
            {breakage.activity.map(({ at, message }, index) => (
              <li key={at} style={{ animationDelay: `${index * 120}ms` }}>
                <time dateTime={at}>{at.slice(11, 19)}</time> {message}
              </li>
            ))}
          </ol>
        </div>
      )}
      {/* Always present, so that screen readers announce what appears in it. */}
      <div role="status">{describe(incident, breakage)}</div>
      <p role="alert" className={styles.error}>{error}</p>
      <form action={breakPart}>
        {/* Not `disabled`, which would take the focus away from someone using the keyboard. */}
        <Button
          type="submit"
          variant={incident ? "secondary" : "primary"}
          className={pending ? styles.pending : ""}
          aria-disabled={pending}
          onClick={(event) => pending && event.preventDefault()}
        >
          {pending ? "Sending logs…" : incident ? "Send more errors" : part.action}
          {incident && !pending && <span className={styles.hidden}> from {part.service}</span>}
        </Button>
      </form>
    </Panel>
  );
}

function describe(incident: ShopIncident | null, breakage?: Breakage) {
  if (!incident) return breakage && <p>The errors were stored. There are not enough yet to open an incident.</p>;
  const news = !breakage ? "is active" : breakage.opened ? "opened" : "received more errors";
  // Plain text until the incident page exists (T-005). Then this becomes a link to /incidents/{id}.
  return (
    <div className={styles.incident}>
      <p><strong>Incident #{incident.number}</strong> {news}</p>
      <dl>
        <div><dt>Service</dt><dd>{incident.service}</dd></div>
        <div><dt>Severity</dt><dd>{incident.severity === "critical" ? "Critical" : "High"}</dd></div>
        <div><dt>Rule</dt><dd>{incident.rule}</dd></div>
      </dl>
    </div>
  );
}
