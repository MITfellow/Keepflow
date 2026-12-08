# ADR-0005: Scope boundaries — publisher surfaces out, admin CLI-only, design system supersession

- **Status:** accepted
- **Date:** 2026-12-08
- **Owner:** build brief §3 + §5 (owner-authored)
- **Related:** `docs/00-vision.md` §5; legacy repo Publisher Studio + Admin console; `docs/08-design-system.md`

## Context

The brief explicitly excludes publisher/developer product surfaces (publish/submit screens, studio, dashboards, payouts, publisher sign-up, listing-review UI) and says **no graphical admin console** — agents enter through an internal admin CLI/API that runs the *same* validation/scanning/signing pipeline a future publisher portal would use. The legacy repository contains exactly those surfaces (Publisher Studio with tests; Admin/Moderation console with 64 tests), and its authored design system (`App Store/docs/design-system.md`, black/white + `#0066cc`, no motion) differs from the brief's §9 spec (system blue, squircles, spring motion, blur bars, dark mode).

## Options considered

1. **Chosen: follow the brief exactly.** No publisher UI, no graphical admin console in this repo; admin = CLI + API only. The legacy surfaces stay in the legacy repo as reference. The brief's §9 design spec governs this repo (via `docs/08-design-system.md`), superseding the legacy design system here; the legacy repo keeps its own doc untouched.
2. Keep building publisher/admin UI — contradicts the brief; would spend days on explicitly out-of-scope work.
3. Reconcile both design systems into one — they encode different product directions; forced merge would produce neither. The legacy system remains correct *for the legacy repo*.

## Decision

Option 1. Details:

- **Pipeline boundary:** `packages/validator` + scanner + signer are shared by the admin CLI today and a publisher portal later; the CLI is the proof that adding publishing later needs only UI (R-023). The legacy Publisher Studio demonstrates the eventual UI shape but ships no code here.
- **Operator experience:** CLI ergonomics + `RUNBOOK.md` become first-class (every admin capability documented with examples); CLI actions are audited as actor `admin-cli` (R-016).
- **Design:** `docs/08-design-system.md` in this repo is authoritative for this repo; original-artwork rule (no third-party logos, Apple's included) applies to all generated assets; `system-ui` system font stack (SF-style rendering, no webfont files) avoids SF Pro redistribution issues.
- **Legacy UI notes:** the Phase-1 critique findings (3 weakest things) recorded in legacy `docs/progress.md` feed M3 redesign input.

## Consequences

- Positive: scope matches the brief; operator path is scriptable/testable; design intent has one authority per repo.
- Negative: no visual dashboard for moderation/imports in this phase (accepted: the brief requires it); reviewers missing Publisher Studio must use CLI docs.
- Reversibility: adding a publisher portal later is additive (UI over existing pipeline packages).
- Follow-up: keep legacy demo server available for visual reference until M0 claims the port.
