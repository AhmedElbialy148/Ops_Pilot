import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { QueueHeading, QueueLink } from "@/components/incidents/filters";
import shared from "@/components/incidents/incidents.module.css";
import { Loading } from "@/components/incidents/loading";
import { Board } from "@/components/tickets/board";
import { TicketFilter } from "@/components/tickets/filter";
import { TicketTable } from "@/components/tickets/table";
import styles from "@/components/tickets/tickets.module.css";
import { ViewSwitch } from "@/components/tickets/view-switch";
import { isView, VIEW_COOKIE } from "@/components/tickets/words";
import { Panel } from "@/components/ui/panel";
import { requirePageSession } from "@/server/auth/session";
import { ProblemError } from "@/server/http/problem";
import { listTickets, readBoard } from "@/server/tickets/list";

export const metadata: Metadata = { title: "Tickets" };

type Query = Record<string, string | string[] | undefined>;

export default async function TicketsPage({ searchParams }: { searchParams: Promise<Query> }) {
  const { workspaceId } = await requirePageSession();
  const { view, ...query } = await searchParams;
  if (!isView(view)) {
    // The view of the last visit. It goes into the address, so that a reload or a shared link shows the same.
    const last = (await cookies()).get(VIEW_COOKIE)?.value;
    redirect(`/tickets?view=${isView(last) ? last : "table"}`);
  }
  return (
    <div className={shared.page}>
      <div className={styles.top}>
        <h1>Tickets</h1>
        <ViewSwitch view={view} />
      </div>
      {/* Not loading.tsx: that would also cover the page of one ticket, whose "not found" must answer 404. */}
      <Suspense fallback={<Loading what="tickets" />}>
        {view === "board" ? <BoardView workspaceId={workspaceId} /> : <TableView workspaceId={workspaceId} query={query} />}
      </Suspense>
    </div>
  );
}

const NoTickets = () => (
  <Panel className={shared.empty}>
    <h2 className={shared.heading}>No tickets yet</h2>
    <p>Tickets come from approved proposals. Investigate an incident, and approve the ticket that OpsPilot proposes.</p>
    <p><Link href="/incidents">Go to the incidents</Link></p>
  </Panel>
);

async function BoardView({ workspaceId }: { workspaceId: string }) {
  const board = await readBoard(workspaceId);
  if (board.columns.every(({ total }) => total === 0)) return <NoTickets />;
  return (
    <section className={shared.stack} aria-labelledby="queue">
      <QueueHeading>Board</QueueHeading>
      <Board initial={board} />
    </section>
  );
}

async function TableView({ workspaceId, query }: { workspaceId: string; query: Query }) {
  // Other parameters, such as those that mail programs add to links, are ignored.
  const { status, cursor } = query;
  const list = await listTickets(workspaceId, { ...(status && { status }), ...(cursor && { cursor }) }).catch((error: unknown) => {
    if (error instanceof ProblemError && error.code === "validation") return null;
    throw error;
  });
  const shown = list?.items.length ?? 0;
  if (list && shown === 0 && !status && !cursor) return <NoTickets />;

  // A valid status is a single text.
  const chosen: Record<string, string> = { view: "table", ...(list && typeof status === "string" && status && { status }) };
  const older = list?.nextCursor && new URLSearchParams({ ...chosen, cursor: list.nextCursor });
  return (
    <>
      <TicketFilter status={chosen.status ?? ""} />
      <Panel className={shared.stack} aria-labelledby="queue">
        <div className={shared.top}>
          <QueueHeading>Ticket list</QueueHeading>
          <p role="status" className={shared.muted}>
            {!list ? "This filter is not valid."
              : shown === 0 ? "No tickets match."
              : `${shown} ${shown === 1 ? "ticket" : "tickets"}${cursor || older ? " on this page" : ""}, newest first`}
          </p>
        </div>
        {list && shown > 0 ? <TicketTable items={list.items} /> : (
          <div className={shared.empty}>
            <p>{list ? "Try another status, or show all tickets." : "The address contains a filter that OpsPilot does not know."}</p>
          </div>
        )}
        <div className={shared.pages}>
          {list && cursor && <QueueLink href={`/tickets?${new URLSearchParams(chosen)}`}>Back to the newest</QueueLink>}
          {older && <QueueLink href={`/tickets?${older}`}>Older tickets</QueueLink>}
          {(status || !list || shown === 0) && <QueueLink href="/tickets?view=table">Reset filter</QueueLink>}
        </div>
      </Panel>
    </>
  );
}
