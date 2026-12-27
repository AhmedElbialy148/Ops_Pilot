import { requireSameOrigin } from "@/server/auth/origin";
import { requireSession } from "@/server/auth/session";
import { breakShop } from "@/server/demo-shop/shop";
import { route } from "@/server/http/problem";

export const POST = route(async (request: Request, { params }: { params: Promise<{ key: string }> }) => {
  requireSameOrigin(request.headers);
  const { workspaceId } = await requireSession();
  return Response.json(await breakShop(workspaceId, (await params).key), { status: 202 });
});
