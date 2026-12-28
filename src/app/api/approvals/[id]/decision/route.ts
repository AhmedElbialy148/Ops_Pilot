import { after } from "next/server";
import { decide } from "@/server/approvals/decide";
import { requireSameOrigin } from "@/server/auth/origin";
import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { readJson } from "@/server/http/validate";
import { advanceRun } from "@/server/runs/execute";

/** The rest of the run continues after the reply. */
export const maxDuration = 300;

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  requireSameOrigin(request.headers);
  const session = await requireSession();
  const { decided, run } = await decide(session, (await params).id, await readJson(request));
  // Best effort, as when a run starts. Otherwise the run's event stream continues it, and in the end the hourly job.
  after(() => advanceRun(run));
  return Response.json(decided);
});
