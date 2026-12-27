import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { listIncidents } from "@/server/incidents/queue";

export const GET = route(async (request: Request) => {
  const { workspaceId } = await requireSession();
  const { searchParams } = new URL(request.url);
  // A repeated parameter stays a list, which the schema refuses.
  const input = Object.fromEntries(
    [...new Set(searchParams.keys())].map((key) => {
      const all = searchParams.getAll(key);
      return [key, all.length > 1 ? all : all[0]];
    }),
  );
  return Response.json(await listIncidents(workspaceId, input));
});
