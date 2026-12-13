/**
 * UI fragment: home-transcript-column
 *
 * Codex Home proportions for the main column. The column width itself
 * (max-width 840px, centred) stays owned by ui.ts `.chat-main`; the
 * composer and `.home-suggestions` inherit that same column because
 * they live inside `.chat-main`. This fragment only adds the Home
 * (empty-transcript) behaviour: the transcript wrap grows to fill the
 * generous empty space instead of being capped at the thread height,
 * suggestions sit under the composer with breathing room below, and
 * wide viewports get side padding. CSS-only; no markup or script.
 */

const css = `.chat-main { width: 100%; }
.chat-main:has(#chat-transcript-empty) .dx-transcript-wrap { flex: 1 1 auto; }
.chat-main:has(#chat-transcript-empty) #chat-transcript { max-height: none; }
.chat-main:has(#chat-transcript-empty) .home-suggestions { margin-bottom: clamp(96px, 16vh, 200px); }
#chat-status-line:empty { display: none; }
`;

export const FRAGMENT = { id: "home-transcript-column", html: "", css, js: "" } as const;
