import { expireProposals } from "@/server/approvals/expiry";
import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { findRun, runNotFound } from "@/server/runs/run";

export const GET = route(async (_: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { workspaceId, userId } = await requireSession();
  await expireProposals(workspaceId);
  const run = await findRun(workspaceId, (await params).id, userId);
  if (!run) throw runNotFound();
  return Response.json(run);
});
