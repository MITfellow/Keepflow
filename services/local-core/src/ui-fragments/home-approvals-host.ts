/**
 * UI fragment: home-approvals-host
 *
 * CSS-only spacing for the approvals host on Home. The shell renders
 * `[data-fragment="approvals"]` between the transcript and the composer;
 * this fragment owns no markup or script. Coordinator splices this
 * fragment's `css` after the approvals fragment's CSS so:
 * - the empty host (`> .dx-approvals-empty`, "No approvals waiting.")
 *   collapses entirely instead of leaving an empty gap on Home, and
 * - approval cards restate their `margin: 8px 0` rhythm scoped under
 *   the host (self-contained even if the approvals CSS is not spliced).
 */

const CSS = `[data-fragment="approvals"] { margin: 0; }
[data-fragment="approvals"]:has(> .dx-approvals-empty) { display:none; }
[data-fragment="approvals"] .dx-approval-card { margin: 8px 0; }
`;

export const FRAGMENT = {
  id: "home-approvals-host",
  html: "",
  css: CSS,
  js: "",
} as const;

/** Fragment shape the integrator consumes. */
export type HomeApprovalsHostFragment = typeof FRAGMENT;
