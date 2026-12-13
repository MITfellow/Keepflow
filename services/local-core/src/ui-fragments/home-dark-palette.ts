/**
 * UI fragment: home-dark-palette (CSS-only; html/js empty).
 *
 * Tunes the dark tokens to the Codex Home mac dark palette,
 * measured approximately from app-codex-app-basic-dark.webp:
 * sidebar deep blue-charcoal ~#23232e, main near-black ~#101012,
 * composer ~#26262c, hairlines white ~8%.
 *
 * ORDERING (coordinator): splice this fragment's CSS LAST — after
 * the shell `:root[data-theme="dark"]` block in `src/ui.ts` (same
 * specificity, later wins) and after every other fragment.
 * Caveat: the settings fragment's scoped rule
 * `:root[data-theme="dark"] .settings-fragment` has higher
 * specificity and also sets distinct --settings-* names, so it
 * can still win inside that subtree regardless of order; the
 * coordinator must harmonise it separately if settings must
 * follow this palette.
 *
 * Contrast (WCAG relative luminance, computed):
 * --muted #a1a1a6 on --paper #101012 = 7.39:1 (>= 4.5 ✓)
 * --muted #a1a1a6 on --sidebar #23232e = 6.04:1 (>= 4.5 ✓)
 * --border is decorative/non-text (hairline separators only);
 * it is not required to meet text contrast.
 */

export const FRAGMENT = {
  id: "home-dark-palette",
  html: "",
  css: `:root[data-theme="dark"] {
  --ink: #f5f5f7;
  --paper: #101012;
  --inset: #1d1d21;
  --muted: #a1a1a6;
  --border: #2e2e33;
  --border-strong: #48484f;
  --accent: #6cb2f5;
  --accent-hover: #8fc3f8;
  --danger-ink: #ff8a80;
  --sidebar: #23232e;
  --sidebar-active: #33333f;
}
`,
  js: "",
} as const;
