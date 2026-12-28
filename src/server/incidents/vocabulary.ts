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

/** The app that an incident is about. */
export type ProjectRef = { id: string; name: string; kind: "demo" | "real" };

/** Selects a ProjectRef from a row of projects. */
export const projectSql = (row: string) => `jsonb_build_object('id', ${row}.id, 'name', ${row}.name, 'kind', ${row}.kind)`;

/** Who is looking. Always from the verified session. */
export type Viewer = Pick<Session, "workspaceId" | "userId">;
