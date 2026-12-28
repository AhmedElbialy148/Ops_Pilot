import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { Time } from "@/components/incidents/badges";
import { IncidentList } from "@/components/incidents/incident-list";
import shared from "@/components/incidents/incidents.module.css";
import { Loading } from "@/components/incidents/loading";
import { describeEvent } from "@/components/incidents/words";
import { Panel } from "@/components/ui/panel";
import { requirePageSession, type Session } from "@/server/auth/session";
import { overview } from "@/server/incidents/overview";
import styles from "./overview.module.css";

export const metadata: Metadata = { title: "Command center" };

export default async function OverviewPage() {
  const session = await requirePageSession();
  return (
    <div className={shared.page}>
      <h1>Command center</h1>
      <Suspense fallback={<Loading what="your incidents" />}><Incidents session={session} /></Suspense>
    </div>
  );
}

async function Incidents({ session }: { session: Session }) {
  const { total, projects, exampleId, open, investigating, critical, attention, activity } = await overview(session);
  // The recorded example is not something that happened here.
  if (total === (exampleId ? 1 : 0)) {
    return (
      <Panel className={shared.empty}>
        <h2 className={shared.heading}>Your workspace is ready</h2>
        {session.role === "guest" && <p>It is private to this browser and contains only demo data.</p>}
        <p>
          Nothing has gone wrong yet. Break a part of the demo shop, and OpsPilot opens an incident by itself when it
          sees the errors.
        </p>
        <p><Link href="/demo-shop">Go to the demo shop</Link></p>
        {exampleId && (
          <p>Or first <Link href={`/incidents/${exampleId}`}>see a finished investigation</Link>, recorded earlier.</p>
        )}
      </Panel>
    );
  }
  const active = open + investigating;
  return (
    <>
      <dl className={styles.figures}>
        <Figure label="Active incidents" value={active} note={`${critical} critical`} />
        <Figure label="Open" value={open} note={<Link href="/incidents?status=open">Show open</Link>} />
        <Figure
          label="Investigating" value={investigating}
          note={<Link href="/incidents?status=investigating">Show investigating</Link>}
        />
      </dl>
      <div className={styles.columns}>
        <Panel className={shared.stack} aria-labelledby="attention">
          <div className={shared.top}>
            <h2 id="attention" className={shared.heading}>Incidents needing attention</h2>
            <Link href="/incidents">Show all</Link>
          </div>
          {attention.length === 0
            ? <p>Nothing needs attention. Every incident is resolved or closed.</p>
            : <IncidentList items={attention} label="Incidents needing attention" />}
          {active > attention.length && (
            <p className={shared.muted}>{attention.length} of {active} active incidents, critical ones first.</p>
          )}
        </Panel>
        <Panel className={shared.stack} aria-labelledby="activity">
          <h2 id="activity" className={shared.heading}>Recent activity</h2>
          <ol className={shared.timeline}>
            {activity.map(({ incident, event }) => (
              <li key={`${incident.id} ${event.seq}`}>
                <p>{describeEvent(event)}</p>
                <p className={`${shared.muted} ${shared.outside}`}>
                  <Link href={`/incidents/${incident.id}`} prefetch={false}>Incident #{incident.number}</Link>
                  {" "}· {projects > 1 && `${incident.project.name} · `}{incident.service} · <Time at={event.at} />
                </p>
              </li>
            ))}
          </ol>
        </Panel>
      </div>
    </>
  );
}

function Figure({ label, value, note }: { label: string; value: number; note: React.ReactNode }) {
  return (
    <div className={styles.figure}>
      <dt>{label}</dt>
      <dd className={styles.value}>{value}</dd>
      <dd className={shared.muted}>{note}</dd>
    </div>
  );
}
