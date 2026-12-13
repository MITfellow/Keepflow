/**
 * UI fragment: Home sidebar brand (top-left wordmark area).
 *
 * CSS-only fragment: the markup already exists in SHELL_HTML in
 * src/ui.ts (.sidebar-brand with .brand-mark svg + .brand-name
 * "AgentStore Desktop", above the primary nav). Append css to the
 * stylesheet at integration; html and js are intentionally empty.
 */

const css = `/* body.win-controls-visible .sidebar-col padding-top (44px) is handled in ui.ts; do not duplicate it here. */
.sidebar-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 16px 6px;
  -webkit-app-region: drag;
}

.brand-mark svg {
  width: 20px;
  height: 20px;
  color: var(--ink);
}

.brand-name {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0;
  color: var(--ink);
}
`;

export const FRAGMENT = { id: "home-sidebar-brand", html: "", css, js: "" } as const;
