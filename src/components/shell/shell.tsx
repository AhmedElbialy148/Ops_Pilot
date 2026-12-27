import type { ReactNode } from "react";
import { signOut } from "@/app/(auth)/actions";
import { Brand } from "@/components/ui/brand";
import { Button } from "@/components/ui/button";
import type { Role } from "@/server/auth/session";
import { NAV } from "./nav";
import { CurrentScreen, NavList } from "./nav-list";
import styles from "./shell.module.css";

const expiryFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC",
});

type Props = { role: Role; expiresAt: Date | null; children: ReactNode };

export function Shell({ role, expiresAt, children }: Props) {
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
            {expiresAt && (
              <span>Demo ends <time dateTime={expiresAt.toISOString()}>{expiryFormat.format(expiresAt)} UTC</time></span>
            )}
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
