import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { env } from "./env";

type Cookie = { name: string; value: string };
type CookieSettings = { httpOnly: true; secure: boolean; sameSite: "lax"; path: "/"; maxAge: number };

/** Renewed whenever the session is refreshed, so it runs out a week after the last visit. */
const LIFETIME_SECONDS = 7 * 24 * 60 * 60;

/** How long a page may wait for Supabase to check or renew a session. The library itself retries for about 25 seconds. */
const SESSION_CHECK_MS = 4_000;

/** Fails when a session check takes too long, so that an outage shows an error page and not a blank one. */
export async function withinTimeLimit<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SessionCheckTimeout()), SESSION_CHECK_MS);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export class SessionCheckTimeout extends Error {
  override name = "SessionCheckTimeout";
}

/**
 * The library deletes the session when a renewal is rate limited, which would lock a guest out of their
 * workspace for good. Reporting it as an outage keeps the session, and stops further calls while limited.
 */
function keepSessionWhenRateLimited(): typeof fetch {
  let limited = false;
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/auth/v1/token")) return fetch(input, init);
    if (!limited) {
      const reply = await fetch(input, init);
      if (reply.status !== 429) return reply;
      limited = true;
    }
    return new Response(null, { status: 503 });
  };
}

/** Acts as the person whose session is in these cookies. Row-level security applies. */
export function clientFromCookies(getAll: () => Cookie[], set: (cookie: Cookie, settings: CookieSettings) => void) {
  return createServerClient(env.supabaseUrl(), env.publishableKey(), {
    global: { fetch: keepSessionWhenRateLimited() },
    cookies: {
      getAll,
      setAll: (all) => {
        for (const { name, value, options } of all) {
          set({ name, value }, {
            httpOnly: true,
            // Browsers accept secure cookies on http://localhost, except Safari.
            secure: process.env.NODE_ENV === "production",
            sameSite: "lax",
            path: "/",
            // Zero removes the cookie. The library replaces any other lifetime with 400 days, so it is set here.
            maxAge: options.maxAge === 0 ? 0 : LIFETIME_SECONDS,
          });
        }
      },
    },
  });
}

/**
 * For pages, server actions and route handlers. Route handlers using this must be wrapped in `route()`,
 * which stops replies that may carry a refreshed session cookie from being cached.
 */
export async function userClient() {
  const store = await cookies();
  return clientFromCookies(
    () => store.getAll(),
    ({ name, value }, settings) => {
      try {
        store.set(name, value, settings);
      } catch {
        // Pages cannot set cookies; src/proxy.ts refreshes the session before they run.
      }
    },
  );
}
