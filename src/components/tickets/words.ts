import type { Tone } from "@/components/ui/badge";
import type { TicketStatus } from "@/server/tickets/vocabulary";

export const TICKET_STATUS: Record<TicketStatus, { label: string; tone: Tone }> = {
  open: { label: "Open", tone: "neutral" },
  in_progress: { label: "In progress", tone: "warning" },
  done: { label: "Done", tone: "success" },
};

export const VIEWS = { table: "Table", board: "Board" } as const;
export type View = keyof typeof VIEWS;

/** Remembers the chosen view for the next visit. The server reads it, so that the first thing shown is right. */
export const VIEW_COOKIE = "tickets_view";

export const isView = (value: unknown): value is View => typeof value === "string" && Object.hasOwn(VIEWS, value);
