/**
 * UI fragment: home-token-panel
 *
 * CSS-only scoped override for the existing token prompt panel
 * (#core-token-panel.panel in src/ui.ts), shown in the
 * unauthenticated browser state. Its html/js are empty because the
 * panel markup and behaviour already live in the shell; this
 * fragment only keeps the panel from disturbing the Home layout
 * when visible. Every rule is scoped under #core-token-panel.
 */

const css = `#core-token-panel { border-radius: 12px; padding: 16px; margin: 0 0 12px; background: var(--paper, #ffffff); border: 1px solid var(--border, #d2d2d7); }
#core-token-panel h2 { font-size: 15px; }
#core-token-panel p { font-size: 13px; color: var(--muted, #515154); }
#core-token-panel code { font-size: 12px; }
#core-token-panel input { height: 40px; min-height: 40px; font-size: 13px; border-radius: 8px; }
#core-token-panel button { height: 36px; min-height: 36px; border-radius: 8px; font-size: 13px; }
`;

export const FRAGMENT = {
  id: "home-token-panel",
  html: "",
  css,
  js: "",
} as const;
