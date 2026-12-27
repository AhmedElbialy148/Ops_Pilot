import { describeSession, requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";

export const GET = route(async () => Response.json(describeSession(await requireSession())));
