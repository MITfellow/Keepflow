"use client";

import { usePathname } from "next/navigation";

const GROUPS: Array<{ heading: string; links: Array<{ href: string; label: string }> }> = [
  {
    heading: "Start",
    links: [
      { href: "/", label: "Getting started" },
      { href: "/quickstart", label: "Local quickstart" },
    ],
  },
  {
    heading: "Guides",
    links: [
      { href: "/authentication", label: "Authentication" },
      { href: "/workspaces", label: "Workspaces & members" },
      { href: "/catalog", label: "Catalog" },
      { href: "/search", label: "Search" },
      { href: "/packages", label: "Agent packages" },
    ],
  },
  {
    heading: "Reference",
    links: [
      { href: "/api", label: "API reference" },
      { href: "/errors", label: "Errors" },
      { href: "/concepts", label: "Concepts" },
      { href: "/security", label: "Security" },
      { href: "/changelog", label: "Changelog" },
    ],
  },
];

/** Docs sidebar with current-page state (aria-current for AT). */
export function DocsNav() {
  const pathname = usePathname();
  // Static export uses trailing slashes (/api/); normalize for matching.
  const current = pathname.replace(/\/$/, "") || "/";
  return (
    <nav aria-label="Documentation">
      {GROUPS.map((group) => (
        <div key={group.heading} style={{ marginBottom: "var(--space-4)" }}>
          <p
            style={{
              margin: "0 0 var(--space-2)",
              padding: "0 var(--space-3)",
              fontSize: 13,
              fontWeight: 700,
              color: "var(--ink-3)",
              textTransform: "uppercase",
              letterSpacing: "0.04em",
            }}
          >
            {group.heading}
          </p>
          {group.links.map((link) => (
            <a
              key={link.href}
              href={link.href}
              aria-current={current === link.href ? "page" : undefined}
            >
              {link.label}
            </a>
          ))}
        </div>
      ))}
    </nav>
  );
}
