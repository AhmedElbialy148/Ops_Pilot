import { requireSession } from "@/server/auth/session";
import { evidenceNotFound, findEvidence } from "@/server/evidence/evidence";
import { route } from "@/server/http/problem";

export const GET = route(async (_: Request, { params }: { params: Promise<{ id: string }> }) => {
  const evidence = await findEvidence((await requireSession()).workspaceId, (await params).id);
  if (!evidence) throw evidenceNotFound();
  return Response.json(evidence);
});
