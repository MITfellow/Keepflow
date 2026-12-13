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
.chat-main:has(#chat-transcript-empty) .dx-composer { padding-bottom: 8px; }
.chat-main:has(#chat-transcript-empty) .dx-composer-toolbar { display: none; }
.chat-main:has(#chat-transcript-empty) .dx-composer-bottom-row { margin-top: 2px; }
.chat-main:has(#chat-transcript-empty) .dx-composer #chat-input { padding-bottom: 2px; resize: none; }
.dx-composer-strip { display: flex; align-items: center; gap: 6px; width: 100%; margin-top: 8px; padding: 6px 8px; border: 1px solid var(--border, #d2d2d7); border-radius: 12px; background: var(--inset, #f5f5f7); }
:root[data-theme="dark"] .dx-composer-strip { background: #1b1b1f; border-color: rgba(255,255,255,0.08); }
.dx-strip-pill { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 8px; border-radius: 6px; color: var(--muted, #515154); font-size: 12.5px; line-height: 1; white-space: nowrap; max-width: 100%; min-width: 0; }
:root[data-theme="dark"] .dx-strip-pill { color: #a1a1a8; }
.dx-strip-icon { flex: 0 0 auto; }
#dx-strip-project { overflow: hidden; text-overflow: ellipsis; }
`;

export const FRAGMENT = {
  id: "home-composer-shell",
  html: "",
  css: CSS,
  js: "",
} as const;

/** Fragment shape the integrator consumes. */
export type HomeComposerShellFragment = typeof FRAGMENT;
