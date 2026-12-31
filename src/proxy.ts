import { NextResponse, type NextRequest } from "next/server";
import { clientFromCookies, withinTimeLimit } from "@/server/db/user";
import { describe } from "@/server/http/problem";

/**
 * Renews an expired session before a page or API read runs, because a page cannot save the new cookie itself.
 * This is not an access check: pages and routes verify the session in src/server/auth/session.ts.
 */
export async function proxy(request: NextRequest) {
  // Server actions and API writes can save cookies themselves. Doing it here too could undo a sign-in or sign-out in
  // the same request. A slow page in another tab can still replace a new sign-in; signing in again fixes that.
  if (request.method !== "GET" && request.method !== "HEAD") return NextResponse.next();

  const renewed: Parameters<Parameters<typeof clientFromCookies>[1]>[] = [];
  try {
    const client = clientFromCookies(
      () => request.cookies.getAll(),
      (cookie, settings) => {
        renewed.push([cookie, settings]);
        // For the page that runs next, in this same request.
        if (settings.maxAge === 0) request.cookies.delete(cookie.name);
        else request.cookies.set(cookie.name, cookie.value);
      },
    );
    // Reads the cookie, and contacts Supabase only when the token has expired.
    await withinTimeLimit(client.auth.getSession());
  } catch (error) {
    // The page makes its own check and shows the failure.
    console.error(JSON.stringify({ level: "error", event: "session_refresh_failed", error: describe(error) }));
  }

  const reply = NextResponse.next({ request: { headers: request.headers } });
  for (const [{ name, value }, settings] of renewed) reply.cookies.set(name, value, settings);
  if (renewed.length > 0) reply.headers.set("cache-control", "private, no-store");
  return reply;
}

export const config = {
  // Everything except files and the routes that do not use a session.
  matcher: ["/((?!_next/|favicon\\.ico|icon\\.svg|api/health|api/ingest/|api/session/guest).*)"],
};
