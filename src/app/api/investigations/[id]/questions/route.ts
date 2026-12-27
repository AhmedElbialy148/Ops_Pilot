import { after } from "next/server";
import { requireSameOrigin } from "@/server/auth/origin";
import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { readJson } from "@/server/http/validate";
import { askQuestion } from "@/server/runs/ask";
import { advanceRun } from "@/server/runs/execute";

/** The first part of the run continues after the reply. */
export const maxDuration = 300;

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  requireSameOrigin(request.headers);
  const session = await requireSession();
  const run = await askQuestion(session, (await params).id, await readJson(request));
  // Best effort, as in start-run.
  after(() => advanceRun({ workspaceId: session.workspaceId, runId: run.id }));
  return Response.json(run, { status: 202, headers: { location: `/api/runs/${run.id}` } });
});
