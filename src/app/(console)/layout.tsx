import type { ReactNode } from "react";
import { Shell } from "@/components/shell/shell";
import { currentAccess, requirePageSession } from "@/server/auth/session";

export default async function ConsoleLayout({ children }: { children: ReactNode }) {
  try {
    await currentAccess();
  } catch {
    // error.tsx cannot catch a failure in its own layout. The page repeats this one, and error.tsx shows it.
    return children;
  }
  const { role, expiresAt } = await requirePageSession();
  return <Shell role={role} expiresAt={expiresAt}>{children}</Shell>;
}
