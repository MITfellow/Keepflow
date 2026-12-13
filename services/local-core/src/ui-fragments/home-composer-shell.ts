/**
 * UI fragment: home-composer-shell
 *
 * CSS-only elevation/polish for the Home composer card (`.dx-composer`,
 * `#chat-form` in the shell): a slightly elevated surface vs the main
 * background, ~20px radius, hairline border. Coordinator splices this
 * fragment's `css` after the composer fragment's CSS so these rules
 * restate/override the composer card shell (padding 14px, radius 20px).
 * Dark composer surface `#26262c` sits elevated vs the dark main
 * background `#101012` (Codex Home pattern).
 */

const CSS = `.dx-composer { background: var(--paper, #fff); border: 1px solid var(--border,#d2d2d7); border-radius: 20px; padding: 14px 14px 10px; }
:root[data-theme="dark"] .dx-composer { background: #26262c; border-color: rgba(255,255,255,0.09); }
.dx-composer:focus-within { border-color: var(--border-strong); }
:root[data-theme="dark"] .dx-composer:focus-within { border-color: var(--border-strong); }
.dx-composer #chat-input::placeholder { color: var(--muted, #515154); }
.chat-main:has(#chat-transcript-empty) .dx-composer-toolbar { display: none; }
.chat-main:has(#chat-transcript-empty) .dx-composer-bottom-row { margin-top: 4px; }
.chat-main:has(#chat-transcript-empty) .dx-composer #chat-input { padding-bottom: 2px; }
`;

export const FRAGMENT = {
  id: "home-composer-shell",
  html: "",
  css: CSS,
  js: "",
} as const;

/** Fragment shape the integrator consumes. */
export type HomeComposerShellFragment = typeof FRAGMENT;
