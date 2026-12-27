import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { env } from "./env";

/**
 * Acts as the signed-in person. Row-level security applies.
 * Route handlers using this must be wrapped in `route()`, which stops replies that
 * may carry a refreshed session cookie from being cached.
 */
export async function userClient() {
  const store = await cookies();
  return createServerClient(env.supabaseUrl(), env.publishableKey(), {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (all) => {
        try {
          for (const { name, value, options } of all) store.set(name, value, options);
        } catch {
          // Server Components cannot set cookies; route handlers refresh the session.
        }
      },
    },
  });
}
