"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type MouseEvent } from "react";
import styles from "./tickets.module.css";
import { VIEW_COOKIE, VIEWS, type View } from "./words";

/** The board on this page, if there is one: what is still being saved has to be done before another view is loaded. */
export const openBoard: { settled: (() => Promise<boolean>) | null } = { settled: null };

const YEAR = 365 * 24 * 60 * 60;

export function ViewSwitch({ view }: { view: View }) {
  const router = useRouter();
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    document.cookie = `${VIEW_COOKIE}=${view}; path=/tickets; max-age=${YEAR}; samesite=lax`;
  }, [view]);

  async function leave(event: MouseEvent<HTMLAnchorElement>, href: string) {
    if (!openBoard.settled || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (waiting) return;
    setWaiting(true);
    // Stays when a move failed, because the message is here.
    if (await openBoard.settled()) router.push(href);
    setWaiting(false);
  }

  return (
    <div role="group" aria-label="View" className={styles.views}>
      {Object.entries(VIEWS).map(([name, label]) => {
        const href = `/tickets?view=${name}`;
        const current = name === view;
        return (
          <Link key={name} href={href} aria-current={current ? "true" : undefined} aria-disabled={waiting || undefined}
            onClick={current ? undefined : (event) => void leave(event, href)}>
            {label}
          </Link>
        );
      })}
    </div>
  );
}
