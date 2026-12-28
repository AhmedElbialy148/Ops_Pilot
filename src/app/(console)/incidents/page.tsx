import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { FilterForm, QueueHeading, QueueLink, type Filters } from "@/components/incidents/filters";
import { IncidentList } from "@/components/incidents/incident-list";
import styles from "@/components/incidents/incidents.module.css";
import { Loading } from "@/components/incidents/loading";
import { Panel } from "@/components/ui/panel";
import { requirePageSession } from "@/server/auth/session";
import { ProblemError } from "@/server/http/problem";
import { incidentProjects, incidentServices, listIncidents } from "@/server/incidents/queue";

export const metadata: Metadata = { title: "Incidents" };

type Query = Record<string, string | string[] | undefined>;

export default async function IncidentsPage({ searchParams }: { searchParams: Promise<Query> }) {
  const { workspaceId } = await requirePageSession();
  const query = await searchParams;
  return (
    <div className={styles.page}>
      <h1>Incidents</h1>
      {/* Not loading.tsx: that would also cover the page of one incident, whose "not found" must answer 404. */}
      <Suspense fallback={<Loading what="incidents" />}>
        <Queue workspaceId={workspaceId} query={query} />
      </Suspense>
    </div>
  );
}

async function Queue({ workspaceId, query }: { workspaceId: string; query: Query }) {
  // Other parameters, such as those that mail programs add to links, are ignored.
  const input = Object.fromEntries(
    ["project", "service", "severity", "status", "cursor"].flatMap((name) => (query[name] ? [[name, query[name]]] : [])),
  );
  const [projects, services, queue] = await Promise.all([
    incidentProjects(workspaceId),
    incidentServices(workspaceId),
    listIncidents(workspaceId, input).catch((error: unknown) => {
      if (error instanceof ProblemError && error.code === "validation") return null;
      throw error;
    }),
  ]);
  const { cursor, ...chosen } = input;
  const filtered = Object.keys(chosen).length > 0;

  if (services.length === 0 && !filtered && queue) {
    return (
      <Panel className={styles.empty}>
        <h2 className={styles.heading}>No incidents yet</h2>
        <p>OpsPilot opens one by itself when an app logs too many errors. Break a part of the demo shop to see it.</p>
        <p><Link href="/demo-shop">Go to the demo shop</Link></p>
      </Panel>
    );
  }

  const text = (name: keyof Filters) => (queue && typeof chosen[name] === "string" ? chosen[name] : "");
  const filters: Filters = { project: text("project"), service: text("service"), severity: text("severity"), status: text("status") };
  const older = queue?.nextCursor && new URLSearchParams({ ...(chosen as Record<string, string>), cursor: queue.nextCursor });
  const newest = new URLSearchParams(chosen as Record<string, string>);
  const shown = queue?.items.length ?? 0;
  return (
    <>
      <FilterForm filters={filters} services={services} projects={projects} />
      <Panel className={styles.stack} aria-labelledby="queue">
        <div className={styles.top}>
          <QueueHeading>Incident queue</QueueHeading>
          <p role="status" className={styles.muted}>
            {!queue ? "These filters are not valid."
              : shown === 0 ? "No incidents match."
              : `${shown} ${shown === 1 ? "incident" : "incidents"}${cursor || older ? " on this page" : ""}, newest first`}
          </p>
        </div>
        {queue && shown > 0 ? <IncidentList items={queue.items} label="Incidents" /> : (
          <div className={styles.empty}>
            <p>{queue ? "Try other filters, or show all incidents." : "The address contains a filter that OpsPilot does not know."}</p>
          </div>
        )}
        <div className={styles.pages}>
          {queue && cursor && <QueueLink href={newest.size ? `/incidents?${newest}` : "/incidents"}>Back to the newest</QueueLink>}
          {older && <QueueLink href={`/incidents?${older}`}>Older incidents</QueueLink>}
          {(filtered || !queue || shown === 0) && <QueueLink href="/incidents">Reset filters</QueueLink>}
        </div>
      </Panel>
    </>
  );
}
