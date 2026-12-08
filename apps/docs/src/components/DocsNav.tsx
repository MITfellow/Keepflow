"use client";

import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/", label: "Getting started" },
  { href: "/api", label: "API reference" },
  { href: "/concepts", label: "Concepts" },
  { href: "/security", label: "Security" },
  { href: "/changelog", label: "Changelog" },
];

/** Docs sidebar with current-page state (aria-current for AT). */
export function DocsNav() {
  const pathname = usePathname();
  // Static export uses trailing slashes (/api/); normalize for matching.
  const current = pathname.replace(/\/$/, "") || "/";
  return (
    <nav aria-label="Documentation">
      {LINKS.map((link) => (
        <a
          key={link.href}
          href={link.href}
          aria-current={current === link.href ? "page" : undefined}
        >
          {link.label}
        </a>
      ))}
    </nav>
  );
}
