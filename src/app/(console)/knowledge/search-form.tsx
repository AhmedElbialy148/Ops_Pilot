"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import styles from "./knowledge.module.css";

const FIELD = "knowledge-search";

/** The search lives in the address, so it survives a reload and can be shared. */
export function SearchForm({ text, maxLength }: { text: string; maxLength: number }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [draft, setDraft] = useState(text);
  // Follows the address when it changes in another way, such as an example or the Back button.
  const [shown, setShown] = useState(text);
  if (shown !== text) {
    setShown(text);
    setDraft(text);
  }

  function search(event: FormEvent) {
    event.preventDefault();
    const q = draft.trim();
    // Repeating the search that is shown would only use up a guest's allowance.
    if (pending || q === text) return;
    startTransition(() => router.push(q ? `/knowledge?${new URLSearchParams({ q })}` : "/knowledge"));
  }

  return (
    // The action makes it work before the page is interactive too.
    <form role="search" aria-label="Search the knowledge base" action="/knowledge" onSubmit={search} className={styles.search}>
      <label htmlFor={FIELD}>Search runbooks and past incidents</label>
      <div className={styles.field}>
        <input
          id={FIELD} name="q" type="search" autoComplete="off" maxLength={maxLength} aria-describedby={`${FIELD}-note`}
          value={draft} onChange={(event) => setDraft(event.target.value)}
        />
        <Button type="submit" aria-disabled={pending}>{pending ? "Searching…" : "Search"}</Button>
      </div>
      <p id={`${FIELD}-note`}>
        To search by meaning, the text may be sent to Google, also when AI use is off for your apps. Do not enter secrets or personal data.
      </p>
    </form>
  );
}

/** Disappears together with the results, so the focus moves to the search field first. */
export function ClearSearch() {
  return <Link href="/knowledge" onClick={() => document.getElementById(FIELD)?.focus()}>Clear search</Link>;
}
