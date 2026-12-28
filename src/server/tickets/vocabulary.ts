// The browser uses these too, so this file must not import server code.

/** The columns of the board, in their order. */
export const TICKET_STATUSES = ["open", "in_progress", "done"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const MAX_TITLE = 200;
export const MAX_BODY = 20_000;

/** Characters of a ticket's text that excerpt() needs. */
export const EXCERPT_FROM = 400;

/** The start of a ticket's text on one line, for lists. */
export function excerpt(body: string): string {
  const text = [...body.slice(0, EXCERPT_FROM).replace(/\s+/g, " ").trim()];
  return text.length > 160 ? `${text.slice(0, 160).join("").trimEnd()}…` : text.join("");
}
