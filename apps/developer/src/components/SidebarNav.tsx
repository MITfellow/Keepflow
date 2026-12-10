"use client";

/**
 * Primary sidebar navigation (client): needs the current pathname so the
 * active section and page are obvious at a glance. Used by both the desktop
 * sidebar and the mobile menu in the root layout.
 */

import { usePathname } from "next/navigation";

interface NavItem {
  label: string;
  href: string;
}

interface NavGroup {
  /** Group heading; links to the group's landing route (§1.1). */
  label: string;
  href: string;
  /** Tablet rail shows this letter; the full label stays the accessible name. */
  initial: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    label: "Overview",
    href: "/",
    initial: "O",
    items: [{ label: "Overview", href: "/" }],
  },
  {
    label: "Agents",
    href: "/agents",
    initial: "A",
    items: [
      { label: "Agents", href: "/agents" },
      { label: "Tools", href: "/tools" },
      { label: "Teams", href: "/teams" },
    ],
  },
  {
    label: "Releases",
    href: "/releases",
    initial: "R",
    items: [
      { label: "Submissions", href: "/releases/submissions" },
      { label: "Preview channels", href: "/releases/preview-channels" },
    ],
  },
  {
    label: "Results & feedback",
    href: "/analytics",
    initial: "Re",
    items: [
      { label: "Analytics", href: "/analytics" },
      { label: "Reviews", href: "/reviews" },
      { label: "Support", href: "/support" },
    ],
  },
  {
    label: "Finance",
    href: "/finance",
    initial: "F",
    items: [
      { label: "Earnings", href: "/finance/earnings" },
      { label: "Payouts", href: "/finance/payouts" },
      { label: "Tax", href: "/finance/tax" },
    ],
  },
  {
    label: "Build tools",
    href: "/build",
    initial: "B",
    items: [
      { label: "Command line and tokens", href: "/build/cli" },
      { label: "Webhooks", href: "/build/webhooks" },
      { label: "Studio", href: "/build/studio" },
      { label: "Evaluations", href: "/build/evals" },
    ],
  },
  {
    label: "SDK & API",
    href: "/sdk",
    initial: "SDK",
    items: [
      { label: "Overview", href: "/sdk" },
      { label: "API Explorer", href: "/sdk/api" },
      { label: "Upgrade Assistant", href: "/sdk/upgrade" },
      { label: "Runs", href: "/sdk/runs" },
    ],
  },
  {
    label: "Docs",
    href: "/docs",
    initial: "D",
    items: [{ label: "Docs", href: "/docs" }],
  },
  {
    label: "Settings",
    href: "/settings",
    initial: "S",
    items: [{ label: "Settings", href: "/settings" }],
  },
];

function isExact(pathname: string, href: string): boolean {
  return pathname === href;
}

function isInSection(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function SidebarNav() {
  const pathname = usePathname() ?? "";

  return (
    <ul className="nav-groups">
      {NAV_GROUPS.map((group) => {
        const groupExact = isExact(pathname, group.href);
        const groupActive =
          isInSection(pathname, group.href) ||
          group.items.some((item) => isInSection(pathname, item.href));
        const subItems = group.items.filter((item) => item.href !== group.href);
        return (
          <li
            key={group.label}
            className={`nav-group${groupActive ? " is-section-active" : ""}`}
          >
            <a
              className={`nav-group-label${groupExact ? " is-active" : groupActive ? " is-section-active" : ""}`}
              href={group.href}
              aria-current={groupExact ? "page" : undefined}
            >
              <span className="nav-initial" aria-hidden="true">
                {group.initial}
              </span>
              <span className="nav-label">{group.label}</span>
            </a>
            {subItems.length > 0 ? (
              <ul className="nav-sub">
                {subItems.map((item) => {
                  const exact = isExact(pathname, item.href);
                  const section = isInSection(pathname, item.href);
                  return (
                    <li key={item.href}>
                      <a
                        className={`nav-link${exact ? " is-active" : section ? " is-section-active" : ""}`}
                        href={item.href}
                        aria-current={exact ? "page" : undefined}
                      >
                        <span className="nav-initial" aria-hidden="true">
                          {item.label.charAt(0)}
                        </span>
                        <span className="nav-label">{item.label}</span>
                      </a>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
