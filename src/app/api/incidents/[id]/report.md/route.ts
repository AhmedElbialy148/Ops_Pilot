import { requireSession } from "@/server/auth/session";
import { ProblemError, route } from "@/server/http/problem";
import { incidentNotFound } from "@/server/incidents/incident";
import { loadReport } from "@/server/reports/data";
import { renderReport } from "@/server/reports/render";

export const GET = route(async (_: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { workspaceId } = await requireSession();
  const data = await loadReport(workspaceId, (await params).id);
  if (data === "unknown") throw incidentNotFound();
  if (data === "not_ready") {
    throw new ProblemError("report_not_ready", "There is no report yet. You can export one once an investigation has saved its findings.");
  }
  return new Response(renderReport(data, new Date()), {
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `attachment; filename="opspilot-incident-${data.incident.number}.md"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
});
