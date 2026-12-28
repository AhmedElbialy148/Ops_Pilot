import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { Changes, Logs } from "@/components/incidents/evidence";
import { IncidentView } from "@/components/incidents/incident-view";
import { Loading } from "@/components/incidents/loading";
import { Investigation } from "@/components/investigation/investigation";
import { requirePageSession } from "@/server/auth/session";
import { findIncident, incidentEvidence } from "@/server/incidents/incident";
import { reportState } from "@/server/reports/data";

export const metadata: Metadata = { title: "Incident" };

export default async function IncidentPage({ params }: { params: Promise<{ id: string }> }) {
  const viewer = await requirePageSession();
  const incident = await findIncident(viewer, (await params).id);
  // Before anything is sent, so that the reply can still have the status 404.
  if (!incident) notFound();
  const report = await reportState(viewer.workspaceId, incident.id);
  // Not awaited: the status and timeline need not wait for it.
  const evidence = incidentEvidence(viewer, incident.id);
  return (
    <IncidentView
      key={incident.id}
      initial={incident}
      report={report}
      investigation={
        <Suspense fallback={<Loading what="investigation" />}><Investigation viewer={viewer} incidentId={incident.id} /></Suspense>
      }
      changes={<Suspense fallback={<Loading what="changes" />}><Changes evidence={evidence} /></Suspense>}
      logs={<Suspense fallback={<Loading what="logs" />}><Logs service={incident.service} evidence={evidence} /></Suspense>}
    />
  );
}
