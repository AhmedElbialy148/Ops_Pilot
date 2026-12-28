import { requireSameOrigin } from "@/server/auth/origin";
import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { readJson } from "@/server/http/validate";
import { updateTicket } from "@/server/tickets/update";

/** Enough for the longest text, also when many of its characters are escaped. */
const MAX_BYTES = 256 * 1024;

export const PATCH = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  requireSameOrigin(request.headers);
  const session = await requireSession();
  return Response.json(await updateTicket(session, (await params).id, await readJson(request, MAX_BYTES)));
});
