import { requireSameOrigin } from "@/server/auth/origin";
import { requireOwner } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { readJson } from "@/server/http/validate";
import { deleteProject, updateProject } from "@/server/projects/projects";

/** Deleting many logs takes a while. */
export const maxDuration = 300;

type Context = { params: Promise<{ id: string }> };

export const PATCH = route(async (request: Request, { params }: Context) => {
  requireSameOrigin(request.headers);
  const owner = await requireOwner();
  return Response.json(await updateProject(owner, (await params).id, await readJson(request)));
});

export const DELETE = route(async (request: Request, { params }: Context) => {
  requireSameOrigin(request.headers);
  const owner = await requireOwner();
  await deleteProject(owner, (await params).id, await readJson(request));
  return new Response(null, { status: 204 });
});
