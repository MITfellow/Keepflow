/**
 * UI fragment: home-light-palette (CSS-only; html/js empty).
 *
 * Tunes the LIGHT tokens to the Codex Home light palette, viewed in
 * app-codex-app-basic-light.webp: sidebar light gray ~#f5f5f7, main
 * white, composer white with a hairline border, ink #1d1d1f.
 *
 * ORDERING (coordinator): splice this fragment's CSS LAST, after the
 * dark palette. File order relative to `home-dark-palette.ts` is
 * irrelevant for the token blocks themselves: the `:not(...)` guard
 * below is mutually exclusive with `:root[data-theme="dark"]`, so
 * this block never applies in dark theme and vice versa.
 *
 * Contrast (WCAG relative luminance, computed):
 * --muted #515154 on --paper #ffffff = 7.91:1 (>= 4.5 ✓)
 * --muted #515154 on --inset/--sidebar #f5f5f7 = 7.26:1 (>= 4.5 ✓)
 * --muted #515154 on --sidebar-active #e8e8ec = 6.47:1 (>= 4.5 ✓)
 * --border is decorative/non-text (hairline separators only);
 * it is not required to meet text contrast.
 */

export const FRAGMENT = {
  id: "home-light-palette",
  html: "",
  css: `:root:not([data-theme="dark"]) {
  --ink: #1d1d1f;
  --paper: #ffffff;
  --inset: #f5f5f7;
  --muted: #515154;
  --border: #dcdce0;
  --border-strong: #86868b;
  --accent: #0066cc;
  --accent-hover: #004f9f;
  --danger-ink: #b3261e;
  --sidebar: #f5f5f7;
  --sidebar-active: #e8e8ec;
}
`,
  js: "",
} as const;
