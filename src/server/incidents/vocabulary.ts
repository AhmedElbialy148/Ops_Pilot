import "server-only";
import type { Session } from "@/server/auth/session";

export const SEVERITIES = ["critical", "high"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const STATUSES = ["open", "investigating", "resolved", "closed"] as const;
export type Status = (typeof STATUSES)[number];

/** Where an incident may go from each status. Closed is final. */
export const MOVES: Record<Status, readonly Status[]> = {
  open: ["investigating", "resolved", "closed"],
  investigating: ["resolved", "closed"],
  resolved: ["open", "closed"],
  closed: [],
};

/** Who is looking. Always from the verified session. */
export type Viewer = Pick<Session, "workspaceId" | "userId">;
