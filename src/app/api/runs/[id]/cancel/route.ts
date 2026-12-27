import { requireSameOrigin } from "@/server/auth/origin";
import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { cancelRun } from "@/server/runs/cancel";

export const POST = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  requireSameOrigin(request.headers);
  return Response.json(await cancelRun(await requireSession(), (await params).id));
});
