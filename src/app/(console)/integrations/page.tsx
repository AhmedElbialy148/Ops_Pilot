import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import shared from "@/components/incidents/incidents.module.css";
import { Loading } from "@/components/incidents/loading";
import { ConnectForm } from "@/components/integrations/connect-form";
import styles from "@/components/integrations/integrations.module.css";
import { ProjectCard } from "@/components/integrations/project-card";
import { LIST_HEADING } from "@/components/integrations/words";
import { Panel } from "@/components/ui/panel";
import { AI_PROVIDER } from "@/server/ai/provider";
import { requirePageSession } from "@/server/auth/session";
import { describeRule } from "@/server/intake/intake";
import { listProjects } from "@/server/projects/projects";

export const metadata: Metadata = { title: "Integrations" };

export default async function IntegrationsPage() {
  const { role, workspaceId } = await requirePageSession();
  return (
    <div className={shared.page}>
      <h1>Integrations</h1>
      {role === "owner" ? (
        <Suspense fallback={<Loading what="your apps" />}><Apps workspaceId={workspaceId} /></Suspense>
      ) : (
        <Panel className={shared.empty}>
          <h2 className={shared.heading}>Only the owner can connect real apps</h2>
          <p>In a demo, the demo shop takes the place of a real app. It sends its logs in the same way.</p>
          <p><Link href="/demo-shop">Go to the demo shop</Link></p>
        </Panel>
      )}
    </div>
  );
}

async function Apps({ workspaceId }: { workspaceId: string }) {
  const projects = await listProjects({ workspaceId });
  const apps = projects.filter(({ kind }) => kind === "real");
  const card = (project: (typeof projects)[number]) => (
    <li key={project.id}><ProjectCard project={project} rule={describeRule(project.errorThreshold, project.windowMinutes)} provider={AI_PROVIDER} /></li>
  );
  return (
    <>
      <Panel className={shared.stack} aria-labelledby="connect">
        <h2 id="connect" className={shared.heading}>Connect an app</h2>
        <p>Your app sends its logs to OpsPilot, which opens an incident when there are too many errors.</p>
        <ul className={styles.points}>
          <li><strong>An app that sends nothing looks healthy.</strong> OpsPilot cannot tell a quiet app from one that has stopped.</li>
          <li>Incidents show only here in OpsPilot. It sends no emails or other messages.</li>
          <li>
            Passwords, keys and other secrets that OpsPilot recognises are masked before logs are stored. Names, email addresses
            and other personal data are not, and an unusual secret can be missed.
          </li>
        </ul>
        <ConnectForm isFirst={apps.length === 0} />
      </Panel>
      <section className={shared.stack} aria-labelledby={LIST_HEADING}>
        <h2 id={LIST_HEADING} tabIndex={-1} className={shared.heading}>Connected apps</h2>
        {apps.length === 0 ? <p>No app is connected yet.</p> : <ul className={styles.list}>{apps.map(card)}</ul>}
      </section>
      <section className={shared.stack} aria-labelledby="demo">
        <h2 id="demo" className={shared.heading}>Demo</h2>
        <ul className={styles.list}>{projects.filter(({ kind }) => kind === "demo").map(card)}</ul>
      </section>
    </>
  );
}
