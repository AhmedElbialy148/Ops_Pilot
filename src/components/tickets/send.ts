import type { Ticket } from "@/server/tickets/ticket";

export type Change = Partial<Pick<Ticket, "title" | "body" | "status" | "beforeId">> & Pick<Ticket, "version">;

export type Answer =
  | { kind: "saved"; ticket: Ticket }
  /** The version was outdated. This is the ticket as it is stored. */
  | { kind: "conflict"; ticket: Ticket }
  | { kind: "gone" }
  /** The demo or the sign-in has ended. */
  | { kind: "ended"; detail: string }
  | { kind: "refused"; detail: string; errors: { field: string; message: string }[] }
  /** It may have been saved. Sending it again is safe: it names the version that the person saw. */
  | { kind: "lost" };

export async function sendChange(id: string, change: Change): Promise<Answer> {
  try {
    const reply = await fetch(`/api/tickets/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(change),
      signal: AbortSignal.timeout(15_000),
      // Finishes a move when the person leaves the page right after it. Browsers refuse it for long texts.
      keepalive: change.body === undefined,
    });
    const body = await reply.json();
    if (reply.ok) return { kind: "saved", ticket: body };
    if (reply.status === 409 && body.current) return { kind: "conflict", ticket: body.current };
    if (reply.status === 404) return { kind: "gone" };
    if (reply.status === 401) return { kind: "ended", detail: body.detail };
    if (reply.status >= 500) return { kind: "lost" };
    return { kind: "refused", detail: body.detail, errors: body.errors ?? [] };
  } catch {
    return { kind: "lost" };
  }
}
