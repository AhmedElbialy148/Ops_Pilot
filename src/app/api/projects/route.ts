import { requireSameOrigin } from "@/server/auth/origin";
import { requireOwner } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { readJson } from "@/server/http/validate";
import { createProject, listProjects } from "@/server/projects/projects";

export const GET = route(async () => Response.json({ items: await listProjects(await requireOwner()) }));

export const POST = route(async (request: Request) => {
  requireSameOrigin(request.headers);
  const owner = await requireOwner();
  return Response.json(await createProject(owner, await readJson(request)), { status: 201 });
});
