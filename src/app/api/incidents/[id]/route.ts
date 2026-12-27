import { requireSameOrigin } from "@/server/auth/origin";
import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { readJson } from "@/server/http/validate";
import { findIncident, incidentEvidence, incidentNotFound } from "@/server/incidents/incident";
import { changeStatus } from "@/server/incidents/status";

type Context = { params: Promise<{ id: string }> };

export const GET = route(async (_: Request, { params }: Context) => {
  const session = await requireSession();
  const incident = await findIncident(session, (await params).id);
  if (!incident) throw incidentNotFound();
  return Response.json({ ...incident, ...(await incidentEvidence(session, incident.id)) });
});

/** Replies with the incident and its timeline, without logs and changes. */
export const PATCH = route(async (request: Request, { params }: Context) => {
  requireSameOrigin(request.headers);
  const session = await requireSession();
  return Response.json(await changeStatus(session, (await params).id, await readJson(request)));
});
