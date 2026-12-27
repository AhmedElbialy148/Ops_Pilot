import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { QueueHeading, QueueLink } from "@/components/incidents/filters";
import shared from "@/components/incidents/incidents.module.css";
import { Loading } from "@/components/incidents/loading";
import { StatusFilter } from "@/components/traces/filter";
import { RunList } from "@/components/traces/run-list";
import { Panel } from "@/components/ui/panel";
import { requirePageSession } from "@/server/auth/session";
import { ProblemError } from "@/server/http/problem";
import { listRuns } from "@/server/traces/list";

export const metadata: Metadata = { title: "Investigations" };

type Query = Record<string, string | string[] | undefined>;

export default async function InvestigationsPage({ searchParams }: { searchParams: Promise<Query> }) {
  const { workspaceId } = await requirePageSession();
  const query = await searchParams;
  return (
    <div className={shared.page}>
      <h1>Investigations</h1>
      {/* Not loading.tsx: that would also cover the page of one run, whose "not found" must answer 404. */}
      <Suspense fallback={<Loading what="investigations" />}>
        <Runs workspaceId={workspaceId} query={query} />
      </Suspense>
    </div>
  );
}

async function Runs({ workspaceId, query }: { workspaceId: string; query: Query }) {
  // Other parameters, such as those that mail programs add to links, are ignored.
  const { status, cursor } = query;
  const list = await listRuns(workspaceId, { ...(status && { status }), ...(cursor && { cursor }) }).catch((error: unknown) => {
    if (error instanceof ProblemError && error.code === "validation") return null;
    throw error;
  });
  const shown = list?.items.length ?? 0;

  if (list && shown === 0 && !status && !cursor) {
    return (
      <Panel className={shared.empty}>
        <h2 className={shared.heading}>No investigations yet</h2>
        <p>When you investigate an incident, this screen shows each step: what was searched, what failed and how long it took.</p>
        <p><Link href="/incidents">Go to the incidents</Link></p>
      </Panel>
    );
  }

  // A valid status is a single text.
  const chosen: Record<string, string> = list && typeof status === "string" && status ? { status } : {};
  const older = list?.nextCursor && new URLSearchParams({ ...chosen, cursor: list.nextCursor });
  const newest = new URLSearchParams(chosen);
  return (
    <>
      <StatusFilter status={chosen.status ?? ""} />
      <Panel className={shared.stack} aria-labelledby="queue">
        <div className={shared.top}>
          <QueueHeading>Runs</QueueHeading>
          <p role="status" className={shared.muted}>
            {!list ? "This filter is not valid."
              : shown === 0 ? "No investigations match."
              : `${shown} ${shown === 1 ? "investigation" : "investigations"}${cursor || older ? " on this page" : ""}, newest first`}
          </p>
        </div>
        {list && shown > 0 ? <RunList items={list.items} /> : (
          <div className={shared.empty}>
            <p>{list ? "Try another status, or show all investigations." : "The address contains a filter that OpsPilot does not know."}</p>
          </div>
        )}
        <div className={shared.pages}>
          {list && cursor && <QueueLink href={newest.size ? `/investigations?${newest}` : "/investigations"}>Back to the newest</QueueLink>}
          {older && <QueueLink href={`/investigations?${older}`}>Older investigations</QueueLink>}
          {(status || !list || shown === 0) && <QueueLink href="/investigations">Reset filter</QueueLink>}
        </div>
      </Panel>
    </>
  );
}
