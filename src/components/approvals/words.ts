import type { Tone } from "@/components/ui/badge";
import type { ApprovalStatus } from "@/server/approvals/vocabulary";

export const APPROVAL_STATUS: Record<ApprovalStatus, { label: string; tone: Tone }> = {
  pending: { label: "Needs your decision", tone: "warning" },
  approved: { label: "Approved", tone: "success" },
  denied: { label: "Denied", tone: "neutral" },
  expired: { label: "Expired", tone: "neutral" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

/** What became of a proposal. Empty while it waits. */
export function describeOutcome(status: ApprovalStatus, ticket: number | null): string {
  switch (status) {
    case "pending": return "";
    case "approved": return ticket === null ? "Creating the ticket…" : `Ticket #${ticket} was created.`;
    case "denied": return "No ticket was created.";
    case "expired": return "Nobody decided within 24 hours, so no ticket was created.";
    case "cancelled": return "The investigation ended before a decision, so no ticket was created.";
  }
}
