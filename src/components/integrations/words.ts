import type { Project } from "@/server/projects/projects";

/** The ID of the heading above the connected apps. */
export const LIST_HEADING = "connected";

// Written out, so that the server and every browser produce the same text.
const number = (value: number) => value.toLocaleString("en-US");

export const amount = (count: number, what: string) => `${number(count)} ${what}${count === 1 ? "" : "s"}`;
export const days = (count: number) => amount(count, "day");

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
/** Warn while there is still time to do something. */
const CLOSE = 0.8;

/** What the owner has to know, because refused logs mean failures that nobody notices. */
export function warningsOf({ refused, today, limits, logRetentionDays }: Pick<Project, "refused" | "today" | "limits" | "logRetentionDays">): string[] {
  const warnings: string[] = [];
  const blind = "Refused logs are lost unless the app sends them again, and OpsPilot cannot see failures in them.";
  if (refused?.limit === "minute") warnings.push(`In the last 24 hours, the app sent more than 60 requests in a minute, and some were refused. ${blind} Send more logs in each request.`);
  if (refused?.limit === "day") warnings.push(`In the last 24 hours, logs were refused because of the limit of ${number(limits.logsPerDay)} a day. ${blind}`);
  if (refused?.limit === "space") warnings.push(`In the last 24 hours, logs were refused because this app has used its ${megabytes(limits.maxBytes)}. ${blind} Keep its logs for fewer days.`);
  if (logRetentionDays === null) return warnings;
  if (refused?.limit !== "day" && today.logs >= limits.logsPerDay * CLOSE) {
    warnings.push(`${number(today.logs)} of ${number(limits.logsPerDay)} logs received today. Further logs are refused at the limit, until midnight UTC.`);
  }
  if (refused?.limit !== "space" && limits.storedBytes >= limits.maxBytes * CLOSE) {
    warnings.push(`The logs of this app use about ${megabytes(limits.storedBytes)} of ${megabytes(limits.maxBytes)}. Keep them for fewer days, or send less.`);
  }
  return warnings;
}
