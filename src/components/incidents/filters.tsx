"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition, type ComponentProps, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import styles from "./incidents.module.css";
import { SEVERITY, STATUS } from "./words";

/** An empty text means no filter. */
export type Filters = { project: string; service: string; severity: string; status: string };

const QUEUE_HEADING = "queue";

export const QueueHeading = ({ children }: Pick<ComponentProps<"h2">, "children">) => (
  <h2 id={QUEUE_HEADING} tabIndex={-1} className={styles.heading}>{children}</h2>
);

/** A link to another view of the queue. It can disappear in that view, so the focus moves to the heading first. */
export function QueueLink(props: ComponentProps<typeof Link>) {
  return <Link {...props} onClick={() => document.getElementById(QUEUE_HEADING)?.focus()} />;
}

/** The filters live in the address, so a filtered queue survives a reload and can be shared. */
export function FilterForm({ filters, services, projects }: { filters: Filters; services: string[]; projects: { id: string; name: string }[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [draft, setDraft] = useState(filters);
  // Follows the address when it changes in another way, such as Reset or the Back button.
  const applied = JSON.stringify(filters);
  const [shown, setShown] = useState(applied);
  if (shown !== applied) {
    setShown(applied);
    setDraft(filters);
  }

  function apply(event: FormEvent) {
    event.preventDefault();
    const query = new URLSearchParams(Object.entries(draft).filter(([, value]) => value));
    startTransition(() => router.push(query.size ? `/incidents?${query}` : "/incidents"));
  }

  const select = (name: keyof Filters, label: string, options: [value: string, text: string][]) => (
    <label className={styles.filter}>
      <span>{label}</span>
      <select name={name} value={draft[name]} onChange={(event) => setDraft({ ...draft, [name]: event.target.value })}>
        <option value="">All</option>
        {options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
    </label>
  );
  // A shared link can name a service that has no incidents here.
  const known = !filters.service || services.includes(filters.service) ? services : [filters.service, ...services];

  const hasChoice = projects.length > 1;
  const unknown = filters.project && !projects.some(({ id }) => id === filters.project) ? [[filters.project, "Another app"] as [string, string]] : [];

  return (
    // The action makes it work before the page is interactive too.
    <form role="search" aria-label="Filter incidents" action="/incidents" onSubmit={apply} className={styles.filters}>
      {(hasChoice || unknown.length > 0) &&
        select("project", "App", [...unknown, ...projects.map(({ id, name }): [string, string] => [id, name])])}
      {select("severity", "Severity", Object.entries(SEVERITY).map(([value, { label }]) => [value, label]))}
      {select("status", "Status", Object.entries(STATUS).map(([value, { label }]) => [value, label]))}
      {select("service", "Service", known.map((name) => [name, name]))}
      <Button type="submit" variant="secondary" aria-disabled={pending}>{pending ? "Applying…" : "Apply filters"}</Button>
    </form>
  );
}
