import { requireSameOrigin } from "@/server/auth/origin";
import { requireOwner } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { deleteDocument } from "@/server/knowledge/upload";

export const DELETE = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  requireSameOrigin(request.headers);
  await deleteDocument(await requireOwner(), (await params).id);
  return new Response(null, { status: 204 });
});
