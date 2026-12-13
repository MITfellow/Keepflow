/**
 * UI fragment: Codex Home sidebar top nav (css-only).
 *
 * Restyles the coordinator's `.tab-bar` — now directly under the
 * sidebar brand as a column of buttons (Chat / Threads / Agents /
 * Tasks / Settings) — into the dense Home sidebar nav look. There is
 * no markup or behaviour here: `html` and `js` are intentionally
 * empty (same convention as empty-states.ts).
 *
 * Coordinator wiring: splice `FRAGMENT.css` LAST among the fragment
 * css (after the sidebar fragment css) so these rules win at equal
 * specificity. All selectors are scoped under `.sidebar-col` so the
 * main-content `.tab-bar` styling in ui.ts is untouched.
 *
 * Mobile: at <=860px the bar becomes a wrapping row. ui.ts already
 * carries that override (`.sidebar-col .tab-bar { flex-direction:
 * row; flex-wrap: wrap; }` under `@media (max-width: 860px)`), and
 * because this css is spliced after it, the block below re-asserts
 * row/wrap rather than fighting it with the base column rule;
 * buttons keep `width: auto` (sized to their label) in the row.
 * Dense 36px rows are the accepted Codex-density tradeoff, matching
 * sidebar-threads.ts; focus-visible rings are kept.
 */

const css = `.sidebar-col .tab-bar {
  display: flex;
  flex-direction: column;
  flex-wrap: nowrap;
  align-items: stretch;
  gap: 2px;
  padding: 6px 8px 10px;
  border-bottom: 1px solid var(--border, #d2d2d7);
}

.sidebar-col .tab-bar .tab-button {
  height: 36px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--ink, #1d1d1f);
  font: inherit;
  font-size: 13px;
  line-height: 1.2;
  text-align: left;
  cursor: pointer;
}

.sidebar-col .tab-bar .tab-button:hover {
  background: var(--inset, #f5f5f7);
}

.sidebar-col .tab-bar .tab-button[aria-selected="true"] {
  border-color: transparent;
  background: var(--sidebar-active, #e9e9ee);
  font-weight: 600;
}

.sidebar-col .tab-bar .tab-button:focus-visible {
  outline: 3px solid var(--accent, #0066cc);
  outline-offset: 2px;
}

@media (max-width: 860px) {
  .sidebar-col .tab-bar {
    flex-direction: row;
    flex-wrap: wrap;
  }

  .sidebar-col .tab-bar .tab-button {
    width: auto;
  }
}
`;

export const FRAGMENT = { id: "home-sidebar-nav", html: "", css, js: "" } as const;
