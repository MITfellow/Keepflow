/**
 * UI fragment: home-reduced-motion
 *
 * CSS-only guard so Home animations/transitions respect
 * prefers-reduced-motion, including the sidebar resume opacity
 * transition (120ms in sidebar-threads.ts).
 */
export const FRAGMENT = {
  id: "home-reduced-motion",
  html: "",
  css: `@media (prefers-reduced-motion: reduce) { .dx-side-resume { transition:none !important; } .dx-transcript-wrap .dx-transcript { scroll-behavior:auto !important; } .home-suggestion { transition:none !important; } }`,
  js: "",
};
