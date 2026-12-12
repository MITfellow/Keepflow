"use client";

import { usePathname } from "next/navigation";
import { DOCS_GROUPS, normalizePathname } from "@/lib/nav";

/**
 * Docs sidebar with current-page state (aria-current for AT).
 * On narrow screens the same nav sits inside a native <details> panel
 * (summary styled at <=860px) so readers can collapse it; on wider
 * screens the summary is hidden and the nav is always shown.
 */
export function DocsNav() {
  const pathname = usePathname();
  const current = normalizePathname(pathname);
  return (
    <details className="docs-nav-details" open>
      <summary className="docs-nav-summary">Documentation sections</summary>
      <nav aria-label="Documentation">
        {DOCS_GROUPS.map((group) => (
          <div key={group.heading} className="docs-nav-group">
            <p className="docs-nav-heading">{group.heading}</p>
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
    </details>
  );
}
