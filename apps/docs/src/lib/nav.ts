/**
 * Single source of truth for documentation order. The sidebar groups and
 * the prev/next pager both read this list, so they can never drift apart.
 */
export type DocsPageLink = { href: string; label: string };

export const DOCS_GROUPS: Array<{
  heading: string;
  links: DocsPageLink[];
}> = [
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

/** Flat reading order used for previous/next navigation. */
export const DOCS_PAGES: DocsPageLink[] = DOCS_GROUPS.flatMap(
  (group) => group.links,
);

/** Static export uses trailing slashes (/api/); normalize for matching. */
export function normalizePathname(pathname: string): string {
  return pathname.replace(/\/$/, "") || "/";
}
