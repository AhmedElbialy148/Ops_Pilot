import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { findRun, runNotFound } from "@/server/runs/run";

export const GET = route(async (_: Request, { params }: { params: Promise<{ id: string }> }) => {
  const run = await findRun((await requireSession()).workspaceId, (await params).id);
  if (!run) throw runNotFound();
  return Response.json(run);
});
