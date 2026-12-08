# Design decisions — AgentStore frontend

Recorded per the Frontend/UI Master Build Prompt §3.5 (choose the more restrained option;
record it; never silently deviate). Date: 2026-12-08.

## D-F1 — Monorepo location beats the brief's root `src/` suggestion

- **Decision:** The app lives at `apps/web` (per backend ADR-0002 layout); the brief's
  internal structure (`app/`, `components/`, `features/`, `lib/`, `mocks/`, `i18n/`,
  `design/`) maps into `apps/web/src/`. `docs/design/` stays at the repo root.
- **Reason:** ADR-0002 (accepted) defines a pnpm-workspace monorepo (`apps/web`,
  `apps/api`, `apps/worker`, `packages/*`). The brief §4 says "adjust only with a reason";
  keeping one workspace avoids a second, divergent structure the backend milestones
  (M0+) will not fit.

## D-F2 — Tailwind v4, CSS-first tokens

- **Decision:** Tailwind CSS v4 (`@import "tailwindcss"`, `@theme inline` referencing the
  CSS-variable tokens in `src/design/tokens.css`). No `tailwind.config.js`.
- **Reason:** Single token file is the source of truth (brief §2 "Tokens only"); v4's
  CSS-first config keeps `@theme` mapped to `var(--…)` so dark/light switch by variable
  value, and arbitrary values are banned by lint rule regardless.

## D-F3 — Sheet: Radix Dialog in P1; vaul deferred to the motion pass (P10)

- **Decision:** P1 `Sheet` is a Radix Dialog styled as a mobile bottom sheet / desktop
  centered dialog per brief §7.12 (detents, drag handle visual, scroll lock, focus trap,
  focus restore). Drag-to-dismiss gestures (vaul) land in P10 polish.
- **Reason:** Checkpoint 1 reviews tokens/primitives/shell statically; gesture physics
  needs the full screen set to judge. No API change later — vaul swaps the mobile
  internals behind the same `Sheet` props.

## D-F4 — Brief §5 tokens supersede backend `docs/08-design-system.md` values

- **Decision:** Implementation follows the frontend brief's exact token values (§5).
  Backend doc 08 and R-189 used slightly different values (accent, radii, type scale)
  written before this brief existed.
- **Follow-up:** Reconcile `docs/08-design-system.md` + R-189 to the brief values in a
  separate docs commit before M1 (not silently). The design *principles* (trust copy,
  states, accessibility floor) in 08 remain valid.

## D-F5 — Fonts: system stack first, Inter Variable via npm package

- **Decision:** `@fontsource-variable/inter` (self-hosted through the bundler) as the
  fallback family after the system stack. SF Pro is never bundled (brief §4).
- **Reason:** One package, no CDN, no manual file management; `font-display: swap` +
  size-adjusted fallback metrics at P10 if CLS budget demands.

## D-F6 — i18n: next-intl english-only (superseded)

- **Decision (2026-12-08, owner):** Hindi dropped ("we not need").
  `messages/hi.json` removed; request config always resolves `en`;
  Settings language section reduced to a note. All strings remain
  externalized in `en.json`, so re-adding a locale needs no component
  changes. Original decision below kept for history.
- **Original decision:** `next-intl` wired at P0 with `en` complete and `hi` translated for every
  string shipped so far (shell labels, specimen). Missing key = CI failure (R-193
  progressive completeness, as fixed in the hostile review).
- **Reason:** Matches backend R-193 as reconciled (per-milestone completeness for shipped
  strings; whole-app Hindi confirmed at M12/P10).

## D-F7 — Storybook deferred until after Checkpoint 1 (disk)

- **Decision:** Storybook config is written, but the install runs after the checkpoint
  review if disk permits (Storybook ≈0.7 GB; free disk is 12.7 GB and falling).
- **Reason:** Checkpoint 1 gate is tokens + specimen + primitives + shell screenshots;
  the specimen page and a component gallery route carry the same review load meanwhile.
  Recorded as a known issue in the checkpoint report — not silently skipped.

## D-F8 — Mock layer arrives at P2, not P1

- **Decision:** P1 ships no mock data and no `src/mocks`. The five tab routes render the
  shell with honest "foundation" empty states until P3 fills them with real (mock-backed)
  screens.
- **Reason:** Brief build order (§3.2) puts the data layer at P2; placeholder boxes are
  banned in *final* screens, and P1 screens are explicitly pre-review scaffolding. No
  fake agent content is invented before the mock fixtures exist.

## D-F9 — `APP_NAME` lives in `src/lib/config.ts` until `packages/config` exists

- **Decision:** `export const APP_NAME = "AgentStore"` in `apps/web/src/lib/config.ts`;
  moves to `packages/config` at backend M0 with an import-path change only.
- **Reason:** brief §0 ("define it once as a single constant"); backend M0 hasn't created
  `packages/config` yet.

## D-F10 — Application logo: splash on open/loading (owner-supplied asset)

- **Decision (2026-12-08, owner):** the supplied logo (`apps/web/public/logo.png`,
  1254×1254 transparent) is the application logo. It shows on app open (boot
  splash while providers/worker initialize, then fades), on route loading
  (`app/loading.tsx` mark), as the sidebar/rail brand, in auth wordmarks, and
  as the favicon/apple-touch icon.
- **Conflict recorded:** the mark uses a rainbow gradient, which the brief's
  color budget (§2) otherwise forbids in chrome. Resolution: the gradient is
  confined to the brand asset itself (like avatar tints); all UI chrome stays
  neutral + single accent. The owner asserts the artwork is theirs to use.
- **Follow-up (non-blocking):** a resized favicon derivative (the source is
  626 KB) when an image pipeline lands; splash timing is one fade (200ms),
  no looping animation.

## D-F11 — Vaul snap detents dropped (footer reachability)

- **Decision (2026-12-08):** mobile Sheet uses vaul single-detent at
  92dvh without snapPoints. The 50% snap detent (brief §7.12) left the
  footer actions below the fold in the mobile E2E journey; single-detent
  keeps the primary action reachable while drag-to-dismiss still works.
- Revisit when a long-form sheet genuinely needs the half state.

## D-F12 — Sidebar iconography modernized (owner feedback)

- **Decision (2026-12-08):** sidebar/rail nav icons move to contemporary
  Phosphor glyphs at 24px — Compass, Cpu (Agents), UsersThree, Toolbox,
  MagnifyingGlass — with fill weight + accent tint when active, regular
  ink-2 at rest. Workspace group icons match at 24px.
- **Why:** the previous 20px Robot/Wrench outline set read dated at
  sidebar size ("old age" per owner). One-family rule (Phosphor) and
  the 16/20/24 size scale are preserved; only glyphs + weights changed.
- **Follow-up:** none blocking; tab bar already uses 24px fill-active.

## Environment limits (brief §16.2 — stated plainly)

- **Cannot test:** physical iOS devices, real screen readers (VoiceOver/JAWS/NVDA) —
  WebKit device emulation + axe only (§14 honest limits).
- **Browsers:** Chromium present; Firefox/WebKit downloads deferred (disk).
- **CI:** no GitHub remote exists; `pnpm verify` is local until the owner approves a repo.
- **Disk:** 12.7 GB free at scaffold time — installs must stay lean; Storybook deferred (D-F7).
- **CPU:** 2 cores — builds and test runs are slow; keep suites small and targeted.

## Ambiguities resolved in the brief text itself

- §7.2 AddButton "price label" states imply per-agent pricing data — data arrives at P2;
  the state machine is built now with typed props.
- §9.9 Configure schedule "On trigger" ↔ backend schedule `kind=trigger` (fixed in the
  hostile review, M6): consistent.
- §5.4 type scale vs backend R-189 (34px large titles etc.): brief wins (D-F4).
