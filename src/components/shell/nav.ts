export type NavItem = {
  label: string;
  icon: string;
  /** Leave out for a screen that does not exist yet: it is shown but cannot be opened. */
  href?: string;
  ownerOnly?: boolean;
};

export const NAV: NavItem[] = [
  { label: "Command center", icon: "◫", href: "/overview" },
  { label: "Incidents", icon: "⚑", href: "/incidents" },
  { label: "Investigations", icon: "⌕", href: "/investigations" },
  { label: "Approvals", icon: "☑", href: "/approvals" },
  { label: "Tickets", icon: "▦", href: "/tickets" },
  { label: "Knowledge", icon: "▤", href: "/knowledge" },
  { label: "Demo shop", icon: "◪", href: "/demo-shop" },
  { label: "Integrations", icon: "⌘", href: "/integrations", ownerOnly: true },
];
