/**
 * UI fragment: home-responsive
 *
 * CSS-only responsive safety for the home / chat shell at 375, 768 and
 * 1280 px (Codex-like stacking). `html` and `js` are intentionally empty:
 * ui.ts already stacks `.app-frame` to a single column at 860px; the
 * rules below restate that plus the home/composer adjustments so the
 * fragment stays correct regardless of stylesheet order.
 *
 * Integrator: append `css` after the composer fragment CSS.
 * The current home prompt is `.dx-transcript-empty::after` in ui.ts;
 * `.home-hero-prompt` is also matched so a renamed hero prompt keeps
 * the same sizes.
 */

const css = `.chat-main { min-width: 0; }
.dx-transcript-wrap { min-width: 0; }
@media (max-width: 860px) {
  .app-frame { grid-template-columns: minmax(0, 1fr); }
  .sidebar-col { position: static; height: auto; }
  .thread-header { flex-wrap: wrap; }
  .chat-main { min-block-size: auto; }
  .home-hero-prompt { font-size: 1.25rem; }
  .dx-transcript-empty::after { font-size: 1.25rem; }
  .dx-composer-bottom-row, .dx-composer-toolbar-row { flex-wrap: wrap; }
  .dx-composer #chat-send, .dx-composer-bottom-row #chat-send { margin-left: auto; }
}
@media (max-width: 560px) {
  .home-hero-prompt { font-size: 1.125rem; }
  .dx-transcript-empty::after { font-size: 1.125rem; }
  .dx-composer { padding: 10px; }
  .dx-composer #chat-agent-select, .dx-composer #chat-mode { max-width: 150px; }
  .sidebar-status { flex-wrap: wrap; }
}
`;

export const FRAGMENT = {
  id: "home-responsive",
  html: "",
  css,
  js: "",
} as const;
