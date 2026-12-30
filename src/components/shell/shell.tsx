import type { ReactNode } from "react";
import { signOut } from "@/app/(auth)/actions";
import { Brand } from "@/components/ui/brand";
import { Button } from "@/components/ui/button";
import { describeSession, type Session } from "@/server/auth/session";
import { NAV } from "./nav";
import { CurrentScreen, NavList } from "./nav-list";
import styles from "./shell.module.css";
import { TimeLeft } from "./time-left";

type Props = { session: Session; children: ReactNode };

export function Shell({ session, children }: Props) {
  const { role, expiresAt, runsLeft } = describeSession(session);
  // Filtered here, on the server, so a guest's page does not contain owner items at all.
  const items = NAV.filter((item) => !item.ownerOnly || role === "owner");
  return (
    <div className={styles.shell}>
      <a className={styles.skip} href="#content">Skip to content</a>
      <header className={styles.sidebar}>
        <div className={styles.brand}><Brand /></div>
        <p className={styles.workspace}>
          Workspace <strong>{role === "owner" ? "Owner" : "Demo data"}</strong>
        </p>
        <NavList items={items} />
      </header>
      <div className={styles.main}>
        <div className={styles.topbar}>
          <p>Workspace / <CurrentScreen items={items} /></p>
          <div className={styles.account}>
            {runsLeft !== null && <span>{runsLeft} {runsLeft === 1 ? "run" : "runs"} left</span>}
            {/* The key starts it again with the newer time after a refresh. */}
            {expiresAt && session.msLeft !== null && <TimeLeft key={session.msLeft} endsAt={expiresAt.toISOString()} msLeft={session.msLeft} />}
            <form action={signOut}>
              <Button type="submit" variant="secondary">{role === "owner" ? "Sign out" : "Leave demo"}</Button>
            </form>
          </div>
        </div>
        <main id="content" tabIndex={-1} className={styles.content}>{children}</main>
      </div>
    </div>
  );
}
