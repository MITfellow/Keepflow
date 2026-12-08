# 08 — Design system

Look and feel: **Apple-inspired, original artwork only** (build brief §9). This document supersedes the legacy `App Store/docs/design-system.md` for this repository (ADR-0005). License-clean: the type stack is SF-style system fonts (`-apple-system`, `BlinkMacSystemFont`, `system-ui`, …; no webfont files shipped) — SF Pro is **not** redistributed with this project (trademark/license cleanliness, R-196).

Design principle: **calm, precise, native-feeling — the platform gets out of the way of the evidence (permissions, numbers, runs), and spends its one moment of boldness on the agent detail hero.**

## 1. Tokens

### Color (CSS variables + TS constants, light/dark via `[data-theme]` + `prefers-color-scheme`)

| Token | Light | Dark | Use |
|---|---|---|---|
| `--system-blue` | `#007AFF` | `#0A84FF` | primary accent, links, focus, active |
| `--system-blue-pressed` | `#0062CC` | `#0A6CD4` | pressed state |
| `--label` | `#000000` | `#F5F5F7` | primary text |
| `--label-secondary` | `#3C3C43` (78%) | `#EBEBF5` (78%) | secondary text |
| `--label-tertiary` | `#6E6E73` | `#8E8E93` | tertiary text |
| `--bg` | `#FFFFFF` | `#000000` | page background |
| `--bg-grouped` | `#F2F2F7` | `#1C1C1E` | grouped/table backgrounds |
| `--fill` | `#787880` (12%) | `#787880` (24%) | fills, skeletons |
| `--separator` | `#3C3C43` (29%) | `#545458` (65%) | **0.5px** hairlines |
| `--green` | `#34C759` | `#30D158` | success, connected, verified |
| `--orange` | `#FF9F0A` | `#FF9F0A` | caution, medium risk |
| `--red` | `#FF3B30` | `#FF453A` | danger, destructive, failed |
| `--scrim` | `#000000` (40%) | `#000000` (60%) | sheet/modal backdrop |

Contrast: target ≥4.5:1 (normal), ≥3:1 (large/UI) in **both** themes — verified by automated contrast tests at M3+ (R-190); not run yet (pre-M0). Color never carries meaning alone: every state has a label/icon too.

### Type

- Stack: `-apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", Inter, Roboto, sans-serif` (SF-style rendering on Apple devices via system fonts; no webfont files shipped).
- Mono (logs, code, diffs): `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`.
- Scale: large title **34/41 bold**; title2 22/28 bold; title3 20/25 semibold; headline 17/22 semibold; body 17/22 regular (callout 16/21); subhead 15/20; footnote 13/18; caption 12/16. Body ≥16px, line-height 1.4–1.6, measure ≤76ch.

### Geometry, elevation, motion

- Radii: cards **20px**; sheets **12–16px** (top corners); inputs/buttons 10–12px; avatars **squircle 22.37%** (superellipse rendering via `border-radius` approximation + generated art); chips pill.
- Spacing scale: 4/8/12/16/20/24/32/40.
- Separators: 0.5px hairlines; grouped lists use inset separators (iOS inset style).
- Bars: nav/tab/toolbars use `backdrop-filter: blur(20px) saturate(180%)` with translucent background; solid fallback where unsupported.
- Elevation: sheets/modals use scrim + subtle shadow only (native-like); cards are flat with hairlines — **no decorative shadows on content cards**.
- Motion: spring approximation stiffness 300 / damping 30 (`cubic-bezier` fallbacks); press-down **scale 0.96** on tappable items; sheet presentation = slide-up + scrim fade (≤300ms); large-title collapse = scroll-linked (transform/opacity only); hero-expand on story open. **All non-essential motion removed under `prefers-reduced-motion: reduce`** (R-197) — state changes remain instant and legible.
- Skeletons: shimmer-free static fill matching final layout for every async surface (R-191, CLS ≤0.1).

### Generated art (originality, R-196)

- Agent/tool/team avatars: deterministic squircle tiles — two-stop gradient seeded from entity id + a single glyph from the **project's own glyph set** (drawn in-repo as SVG paths; no third-party icon sets, no logos).
- No stock photography, no emoji as icons, no third-party marks. Asset inventory file lists every shipped asset with provenance.

## 2. Components (gallery: `/gallery` route — the "equivalent" component gallery, R-198)

Inventory (each in every state: default/pressed/disabled/loading/error/selected, light+dark):

- **Bars:** large-title nav, compact sticky nav, tab bar (mobile), sidebar (desktop), search field, scrim/sheet.
- **Controls:** pill primary button, secondary/tertiary/destructive buttons, icon button, toggle, segmented control, slider (spending cap), stepper, checkbox/radio, chip filter, chip success/warning/danger, avatar (squircle), badge, spinner, progress ring (provisioning), skeleton.
- **Content:** card (agent/tool/team/story), list row (inset grouped), stat strip, histogram, star rating, success-rate chip (with sample size + date slot), permission card (Can Read / Can Spend…), risk badge, price label, code/log block, markdown body (sanitized), empty state, error state, offline banner, toast.
- **Overlays:** sheet (permission review, purchase, filter), modal (write review), dialog (destructive confirm), command palette (⌘K), full-screen viewer (media, pinch zoom), approval dialog (run console).
- **Console:** timeline (plan/tool/observation/draft/final), tool-call card (redacted fields), live cost/time meter, approval pause card.

Gallery page renders each component with controls to toggle state/theme/scale, runs axe on every variant, and is included in visual snapshots.

## 3. Accessibility (WCAG 2.2 AA floor, R-192)

- Semantic HTML first; ARIA only where native fails. Landmarks: banner/nav/main/contentinfo; one h1 per screen; heading order unbroken.
- Focus: visible `:focus-visible` ring (system blue, 2px + 2px offset), never removed; focus trapped and restored in sheets/modals/dialogs (roving tabindex); Esc closes; background `inert`.
- Keyboard: every journey completable by keyboard (journey 24); shortcuts `/`, `Esc`, `⌘/Ctrl+K` (R-183) with conflict-free handling.
- Targets: ≥44×44px for interactive elements (R-189 touch), including compact rows via hit-area expansion.
- Live regions: streaming run output announced politely at meaningful boundaries (not every token); approval requests `role="alert"`; toasts `role="status"`.
- Zoom: usable at 200% (reflow, no horizontal scroll at 320px); text-spacing overrides tolerated.
- Screen readers: walkthrough notes recorded for main journeys each milestone (VoiceOver/NVDA — recorded as environment-performed, honest about coverage).

## 4. Internationalization (R-193/R-194)

- All user-facing strings in `packages/i18n` message catalogs (ICU MessageFormat), keyed, with **English and Hindi** complete per milestone gate; missing key fails CI.
- Locale-aware dates, numbers, currency (Intl API); storage stays integer minor units.
- RTL-ready: logical CSS properties (`margin-inline`, `padding-inline`, `inset-inline-start`), mirrored icons flagged; layout smoke-tested in RTL at M12.
- No text in images (all art carries no baked copy); glyph art is language-neutral.

## 5. Responsive (R-195)

- 320–1920px; breakpoints: <768 mobile (bottom tabs), ≥768 tablet (sidebar + adaptive grid), ≥1280 desktop (~1100px content column).
- Mobile: bottom tab bar, avatar → workspace sheet, push/pop slide; desktop: fades; scroll position preserved on back (R-037..R-039).
- Tested at 320/375/768/1280/1920 in the viewport matrix; no horizontal scroll at any width.

## 6. Content and copy rules

- Sentence case, active voice, plain language (trust surfaces especially — R-089).
- Every number carries its sample size + date, or says "Not enough runs yet" (R-155/156).
- Missing data: "Not provided" / "Not evaluated yet" — never invented, never `false` by default.
- Errors: what happened, what it means, what to do next. No apology theater, no blame, no stack traces.
- Buttons name the outcome ("Add agent", "Approve and run"); consistent naming across surfaces.
- No fake urgency, hidden costs, confirmshaming; destructive confirms state exactly what happens (prefer undo where possible).

## 7. Performance rules (R-191/R-200)

- Server-render catalog/story routes; client JS only for interactive islands (sheets, console, palette).
- Images: generated art is inline SVG or sized assets with explicit dimensions (no CLS); media lazy-loaded.
- Budgets enforced by build-size script + measured metrics (see `07-test-strategy.md` §6).
