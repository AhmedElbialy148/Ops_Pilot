import { createGuest } from "@/server/auth/guest";
import { requireSameOrigin } from "@/server/auth/origin";
import { describeSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";

export const POST = route(async (request: Request) => {
  requireSameOrigin(request.headers);
  const { expiresAt } = await createGuest(request.headers);
  return Response.json(describeSession({ role: "guest", expiresAt, runsUsed: 0 }), { status: 201 });
});
