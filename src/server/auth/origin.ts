import "server-only";
import { ProblemError } from "@/server/http/problem";

/** Call first in every browser write. A page on another site cannot forge `Origin` or `Host`. */
export function requireSameOrigin(headers: Headers): void {
  const origin = headers.get("origin");
  const host = headers.get("host");
  if (!origin || !host || !URL.canParse(origin) || new URL(origin).host !== host) {
    throw new ProblemError("forbidden", "This request did not come from OpsPilot.");
  }
}
