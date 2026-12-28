"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import shared from "@/components/incidents/incidents.module.css";
import { Button } from "@/components/ui/button";
import { TICKET_STATUS } from "./words";

/** The filter of the table lives in the address, as in the incident queue. An empty text means no filter. */
export function TicketFilter({ status }: { status: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [draft, setDraft] = useState(status);
  // Follows the address when it changes in another way, such as Reset or the Back button.
  const [shown, setShown] = useState(status);
  if (shown !== status) {
    setShown(status);
    setDraft(status);
  }

  function apply(event: FormEvent) {
    event.preventDefault();
    startTransition(() => router.push(`/tickets?${new URLSearchParams({ view: "table", ...(draft && { status: draft }) })}`));
  }

  return (
    // The action makes it work before the page is interactive too.
    <form role="search" aria-label="Filter tickets" action="/tickets" onSubmit={apply} className={shared.filters}>
      <input type="hidden" name="view" value="table" />
      <label className={shared.filter}>
        <span>Status</span>
        <select name="status" value={draft} onChange={(event) => setDraft(event.target.value)}>
          <option value="">All</option>
          {Object.entries(TICKET_STATUS).map(([value, { label }]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <Button type="submit" variant="secondary" aria-disabled={pending}>{pending ? "Applying…" : "Apply filter"}</Button>
    </form>
  );
}
