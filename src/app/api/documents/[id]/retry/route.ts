import { after } from "next/server";
import { requireSameOrigin } from "@/server/auth/origin";
import { requireOwner } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { processDocument } from "@/server/knowledge/process";
import { retryDocument } from "@/server/knowledge/upload";

/** Processing continues after the reply. */
export const maxDuration = 300;

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  requireSameOrigin(request.headers);
  const { document, attempt } = await retryDocument(await requireOwner(), (await params).id);
  after(() => processDocument(attempt));
  return Response.json(document, { status: 202 });
});
