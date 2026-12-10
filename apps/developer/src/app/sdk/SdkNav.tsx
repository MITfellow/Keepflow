/**
 * SDK section sub-navigation (SDK M7). Rendered at the top of each /sdk
 * page so the four SDK surfaces stay one click apart without relying on
 * the sidebar alone. Links are real routes; targets are 44px tall via
 * the `.sdk-subnav` styles in globals.css.
 */
const SDK_LINKS = [
  { label: "SDK overview", href: "/sdk" },
  { label: "API Explorer", href: "/sdk/api" },
  { label: "Upgrade Assistant", href: "/sdk/upgrade" },
  { label: "Runs", href: "/sdk/runs" },
] as const;

export function SdkNav({ current }: { current: string }) {
  return (
    <nav aria-label="SDK">
      <ul className="sdk-subnav">
        {SDK_LINKS.map((link) =>
          link.href === current ? (
            <li key={link.href}>
              <span aria-current="page">{link.label}</span>
            </li>
          ) : (
            <li key={link.href}>
              <a href={link.href}>{link.label}</a>
            </li>
          ),
        )}
      </ul>
    </nav>
  );
}
