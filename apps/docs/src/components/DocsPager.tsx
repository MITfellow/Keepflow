"use client";

import { usePathname } from "next/navigation";
import { DOCS_PAGES, normalizePathname } from "@/lib/nav";

/**
 * Previous/next links following the sidebar reading order (lib/nav.ts).
 * Renders only the neighbours that exist: the first page has no
 * "Previous", the last page has no "Next".
 */
export function DocsPager() {
  const pathname = usePathname();
  const current = normalizePathname(pathname);
  const index = DOCS_PAGES.findIndex((page) => page.href === current);
  if (index === -1) return null;
  const previous = index > 0 ? DOCS_PAGES[index - 1] : undefined;
  const next =
    index < DOCS_PAGES.length - 1 ? DOCS_PAGES[index + 1] : undefined;
  if (!previous && !next) return null;
  return (
    <nav className="docs-pager" aria-label="Previous and next pages">
      {previous ? (
        <a className="docs-pager-link" href={previous.href}>
          <span className="docs-pager-label">Previous</span>
          <span className="docs-pager-title">{previous.label}</span>
        </a>
      ) : (
        <span aria-hidden="true" />
      )}
      {next ? (
        <a className="docs-pager-link docs-pager-link--next" href={next.href}>
          <span className="docs-pager-label">Next</span>
          <span className="docs-pager-title">{next.label}</span>
        </a>
      ) : (
        <span aria-hidden="true" />
      )}
    </nav>
  );
}
