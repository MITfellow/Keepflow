/**
 * UI fragment: home-thread-header
 *
 * Codex Home header (app-codex-app-basic-dark.webp): left "New chat",
 * right Commit pill + green/red diffstat. Ours is the `.thread-header`
 * row in ui.ts — the header-pickers fragment (thread title, agent/
 * model controls, quiet chips/diffstat) plus the coordinator-added
 * Stop/Undo/Close/Changes buttons on the right.
 *
 * CSS-only restatement, spliced after ui.ts so the scoped rules win
 * over the base shell rules there: subtle header separation under the
 * row, 32px pill action buttons, and the 148px Windows caption-button
 * overlay clearance. The drag region (`-webkit-app-region`) stays
 * owned by ui.ts and is not restated here. No markup or script.
 */

const css = `.thread-header { min-height: 40px; padding: 4px 0 8px; border-bottom: 1px solid var(--border); margin-bottom: 4px; }
.thread-header .thread-action-btn, .thread-header .thread-changes-btn { height: 32px; min-height: 32px; padding: 0 12px; border-radius: 999px; font-size: 12.5px; flex: none; }
body.win-controls-visible .thread-header { padding-right: 148px; }
`;

export const FRAGMENT = { id: "home-thread-header", html: "", css, js: "" } as const;
