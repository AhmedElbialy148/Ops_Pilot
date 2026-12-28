import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import styles from "@/components/approvals/approvals.module.css";
import { FollowedProposal } from "@/components/approvals/followed-proposal";
import { PastProposal } from "@/components/approvals/past-proposal";
import { QueueHeading, QueueLink } from "@/components/incidents/filters";
import shared from "@/components/incidents/incidents.module.css";
import { Loading } from "@/components/incidents/loading";
import { Panel } from "@/components/ui/panel";
import { listApprovals, notPaused } from "@/server/approvals/approval";
import { requirePageSession, type Session } from "@/server/auth/session";
import { ProblemError } from "@/server/http/problem";

export const metadata: Metadata = { title: "Approvals" };

type Query = Record<string, string | string[] | undefined>;

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<Query> }) {
  const viewer = await requirePageSession();
  const { cursor } = await searchParams;
  return (
    <div className={shared.page}>
      <h1>Approvals</h1>
      <Suspense fallback={<Loading what="approvals" />}><Approvals viewer={viewer} cursor={cursor} /></Suspense>
    </div>
  );
}

const MOST = 100;
const PER_PAGE = 20;

async function Approvals({ viewer, cursor }: { viewer: Session; cursor?: string | string[] }) {
  const [waiting, past] = await Promise.all([
    listApprovals(viewer, { status: "pending", limit: String(MOST) }),
    listApprovals(viewer, { limit: String(PER_PAGE), ...(cursor && { cursor }) }, { past: true }).catch((error: unknown) => {
      if (error instanceof ProblemError && error.code === "validation") return null;
      throw error;
    }),
  ]);
  const early = waiting.items.length ? await notPaused(viewer.workspaceId) : null;

  if (waiting.items.length === 0 && past?.items.length === 0 && !cursor) {
    return (
      <Panel className={shared.empty}>
        <h2 className={shared.heading}>Nothing to approve yet</h2>
        <p>When an investigation finds a likely cause, it proposes a ticket. It is created only if you approve it here or on the incident&apos;s page.</p>
        <p><Link href="/incidents">Go to the incidents</Link></p>
      </Panel>
    );
  }
  return (
    <>
      <Panel className={shared.stack} aria-labelledby="waiting">
        <h2 id="waiting" className={shared.heading}>Waiting for a decision</h2>
        {waiting.items.length === 0 ? <p>Nothing waits for your decision.</p> : (
          <ul className={styles.list} aria-label="Waiting for a decision">
            {waiting.items.map((approval) => <li key={approval.id}><FollowedProposal approval={approval} early={early?.has(approval.id)} /></li>)}
          </ul>
        )}
        {waiting.nextCursor && <p className={shared.muted}>Only the latest {MOST} are shown.</p>}
      </Panel>
      <Panel className={shared.stack} aria-labelledby="queue">
        <QueueHeading>History</QueueHeading>
        {!past ? <p>The address contains a position that OpsPilot does not know.</p>
          : past.items.length === 0 ? <p>{cursor ? "There is nothing older." : "Nothing has been decided yet."}</p>
          : (
            <ul className={styles.list} aria-label="History">
              {past.items.map((approval) => (
                <li key={approval.id}>
                  {/* Following its run also continues it, should the server that did so have stopped. */}
                  {approval.status === "approved" && !approval.ticket
                    ? <FollowedProposal approval={approval} /> : <PastProposal approval={approval} />}
                </li>
              ))}
            </ul>
          )}
        <div className={shared.pages}>
          {cursor && <QueueLink href="/approvals">Back to the newest</QueueLink>}
          {past?.nextCursor && <QueueLink href={`/approvals?${new URLSearchParams({ cursor: past.nextCursor })}`}>Older proposals</QueueLink>}
        </div>
      </Panel>
    </>
  );
}
