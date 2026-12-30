import { after } from "next/server";
import { requireSameOrigin } from "@/server/auth/origin";
import { requireOwner, requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { listDocuments } from "@/server/knowledge/documents";
import { processDocument } from "@/server/knowledge/process";
import { uploadDocument } from "@/server/knowledge/upload";

/** Processing continues after the reply. */
export const maxDuration = 300;

export const GET = route(async () => {
  const { workspaceId } = await requireSession();
  return Response.json({ items: await listDocuments(workspaceId) });
});

export const POST = route(async (request: Request) => {
  requireSameOrigin(request.headers);
  const { document, attempt } = await uploadDocument(await requireOwner(), request);
  after(() => processDocument(attempt));
  return Response.json(document, { status: 202 });
});
