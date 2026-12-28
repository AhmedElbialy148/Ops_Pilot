import { route } from "@/server/http/problem";
import { receiveBatch } from "@/server/intake/receive";

/** For connected apps. Part of the public contract in docs/API.md. */
export const POST = route(async (request: Request) => Response.json(await receiveBatch(request, "changes"), { status: 202 }));
