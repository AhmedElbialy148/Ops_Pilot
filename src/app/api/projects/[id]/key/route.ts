import { requireSameOrigin } from "@/server/auth/origin";
import { requireOwner } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { revokeKey, rotateKey } from "@/server/projects/projects";

type Context = { params: Promise<{ id: string }> };

export const POST = route(async (request: Request, { params }: Context) => {
  requireSameOrigin(request.headers);
  return Response.json(await rotateKey(await requireOwner(), (await params).id), { status: 201 });
});

export const DELETE = route(async (request: Request, { params }: Context) => {
  requireSameOrigin(request.headers);
  await revokeKey(await requireOwner(), (await params).id);
  return new Response(null, { status: 204 });
});
