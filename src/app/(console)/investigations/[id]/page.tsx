import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { TraceView } from "@/components/traces/trace-view";
import { requirePageSession } from "@/server/auth/session";
import { findTrace } from "@/server/traces/trace";

export const metadata: Metadata = { title: "Investigation" };

export default async function InvestigationPage({ params }: { params: Promise<{ id: string }> }) {
  const { workspaceId } = await requirePageSession();
  const trace = await findTrace(workspaceId, (await params).id);
  if (!trace) notFound();
  return <TraceView trace={trace} />;
}
