"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { NavItem } from "./nav";
import styles from "./shell.module.css";

const isCurrent = (path: string, href?: string) => !!href && (path === href || path.startsWith(`${href}/`));

export function NavList({ items }: { items: NavItem[] }) {
  const path = usePathname();
  return (
    <nav aria-label="Main">
      <ul className={styles.nav}>
        {items.map(({ label, icon, href }) => (
          <li key={label}>
            {href ? (
              <Link className={styles.item} href={href} aria-current={isCurrent(path, href) ? "page" : undefined}>
                <span aria-hidden="true">{icon}</span> {label}
              </Link>
            ) : (
              <span className={styles.item}><span aria-hidden="true">{icon}</span> {label}</span>
            )}
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function CurrentScreen({ items }: { items: NavItem[] }) {
  const path = usePathname();
  return <strong>{items.find((item) => isCurrent(path, item.href))?.label}</strong>;
}
