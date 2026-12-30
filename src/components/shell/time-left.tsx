"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

const MINUTE = 60_000;

/** "23 h 59 min", rounded down. */
export function describeLeft(ms: number): string {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return "less than a minute";
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/**
 * How long the demo still lasts. Counts from what the server said, because the visitor's clock can be wrong. Screen
 * readers read the time where it stands, and are told only when it is over.
 */
export function TimeLeft({ endsAt, msLeft }: { endsAt: string; msLeft: number }) {
  const [passed, setPassed] = useState(0);
  useEffect(() => {
    const from = Date.now();
    // More often than it changes, so that it is never far off, also after the computer slept.
    const timer = setInterval(() => setPassed(Date.now() - from), 5_000);
    return () => clearInterval(timer);
  }, []);
  const left = msLeft - passed;
  return (
    <div>
      {left > 0 && <span>Demo ends in <time dateTime={endsAt}>{describeLeft(left)}</time></span>}
      <span aria-live="polite">{left <= 0 && <>Your demo has ended. <Link href="/">Start a new one</Link></>}</span>
    </div>
  );
}
