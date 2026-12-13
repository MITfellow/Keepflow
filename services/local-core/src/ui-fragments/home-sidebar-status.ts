/**
 * UI fragment: home-sidebar-status
 *
 * CSS-only quiet treatment for the sidebar-bottom status block
 * (`.sidebar-status` in the shell: `.status-pill` "Core: …" plus
 * `.status-chip` "Policy: …" / "Device: …"). Codex Home's bottom-left
 * is just quiet "Settings" text; this makes ours equally quiet —
 * borderless, transparent, muted 11.5px text — without hiding
 * meaning: the host text itself ("Core: not paired", etc.) still
 * carries the state, never colour alone. Paired-state emphasis is
 * not possible via CSS alone (only the pill text changes), so none
 * is attempted. Coordinator splices this fragment's `css` after the
 * host `.sidebar-status` / `.status-pill` / `.status-chip` rules so
 * these scoped rules restate/override them. No html/js: the host
 * markup and its live text updates stay untouched.
 */

const CSS = `.sidebar-status { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 16px; border-top: 1px solid var(--border, #d2d2d7); }
.sidebar-status .status-pill { display: inline-flex; align-items: center; min-height: 24px; padding: 2px 0; border: 0; border-radius: 0; background: transparent; color: var(--muted, #515154); font-size: 11.5px; font-weight: 500; line-height: 1.35; }
.sidebar-status .status-chip { display: inline-flex; align-items: center; min-height: 24px; margin-left: 0; padding: 2px 0; border: 0; border-radius: 0; background: transparent; color: var(--muted, #515154); font-size: 11.5px; font-weight: 500; line-height: 1.35; }
`;

export const FRAGMENT = {
  id: "home-sidebar-status",
  html: "",
  css: CSS,
  js: "",
} as const;

/** Fragment shape the integrator consumes. */
export type HomeSidebarStatusFragment = typeof FRAGMENT;
