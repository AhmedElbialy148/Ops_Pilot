import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { DecisionLine, IncidentLink } from "@/components/approvals/proposal-card";
import { Time } from "@/components/incidents/badges";
import shared from "@/components/incidents/incidents.module.css";
import { TicketView } from "@/components/tickets/ticket-view";
import { Panel } from "@/components/ui/panel";
import { requirePageSession } from "@/server/auth/session";
import { findTicket, ticketIdByNumber, ticketOrigin } from "@/server/tickets/ticket";

export const metadata: Metadata = { title: "Ticket" };

export default async function TicketPage({ params }: { params: Promise<{ id: string }> }) {
  const viewer = await requirePageSession();
  const { id } = await params;
  const byNumber = await ticketIdByNumber(viewer.workspaceId, id);
  if (byNumber) redirect(`/tickets/${byNumber}`);
  const [ticket, origin] = await Promise.all([findTicket(viewer.workspaceId, id), ticketOrigin(viewer, id)]);
  if (!ticket || !origin) notFound();
  const { createdAt, approval } = origin;
  return (
    <TicketView
      key={ticket.id}
      initial={ticket}
      origin={
        <Panel className={shared.stack} aria-labelledby="origin">
          <h2 id="origin" className={shared.heading}>Where it comes from</h2>
          <IncidentLink {...approval.incident} />
          <p className={shared.muted}>The incident&apos;s page has the findings and the evidence.</p>
          {approval.decision && <DecisionLine status={approval.status} decision={approval.decision} />}
          <p><Link href="/approvals">Approvals</Link> keeps the text that was approved, also when you edit the ticket.</p>
          <p className={shared.muted}>Created <Time at={createdAt} /></p>
        </Panel>
      }
    />
  );
}
