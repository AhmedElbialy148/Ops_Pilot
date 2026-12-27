import { after } from "next/server";
import { requireSameOrigin } from "@/server/auth/origin";
import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { readJson } from "@/server/http/validate";
import { advanceRun } from "@/server/runs/execute";
import { startRun } from "@/server/runs/start";

/** The first part of the run continues after the reply. */
export const maxDuration = 300;

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  requireSameOrigin(request.headers);
  const session = await requireSession();
  const { run, isNew } = await startRun(session, (await params).id, await optionalJson(request));
  // Best effort. If it does not finish, or never starts, the run's event stream continues the run.
  if (isNew) after(() => advanceRun({ workspaceId: session.workspaceId, runId: run.id }));
  return Response.json(run, { status: isNew ? 202 : 200, headers: { location: `/api/runs/${run.id}` } });
});

/** Every field is optional, so the body is too. */
async function optionalJson(request: Request): Promise<unknown> {
  if (!request.body) return {};
  const [peek, body] = request.body.tee();
  const reader = peek.getReader();
  const { done } = await reader.read();
  void reader.cancel();
  return done ? {} : readJson(new Request(request.url, { method: "POST", body, duplex: "half" } as RequestInit));
}
