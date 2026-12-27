import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { listDocuments } from "@/server/knowledge/documents";

export const GET = route(async () => {
  const { workspaceId } = await requireSession();
  return Response.json({ items: await listDocuments(workspaceId) });
});
