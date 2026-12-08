# Feature checklist — mapped to the Frontend/UI Master Build Prompt

Status key: ✅ done · ◐ partial (see note) · ⏸ deferred (recorded reason)

## Phases (§15)

| Phase | Scope | Status |
|---|---|---|
| P0 Foundations | repo/tooling, tokens, theme, fonts, /design specimen, lint rules, CI | ✅ (CI local `pnpm verify`; GitHub remote not yet created — owner approval pending) |
| P1 Primitives + shell | icons, avatar generator, Button/AddButton/forms/Sheet/Toast/Skeleton, tab bar + sidebar | ✅ Checkpoint 1 passed |
| P2 Data layer | contract, MSW mock, fixtures, content QA, hooks, run simulator | ✅ |
| P3 Discover/Agents/stories | feed, shelves, collections, categories, story pages | ✅ |
| P4 Agent detail | full §9.6, Try-It, permissions, benchmarks, reviews, versions, compare tray | ✅ Checkpoint 2 reached (detail + Try-It verified live) |
| P5 Add/Hire + Configure + Tools | install sheet, configure, tools, connect flow | ✅ |
| P6 Run Console | streaming console, approvals, runs list | ✅ |
| P7 Search/Charts/Leaderboards/Publisher/Compare | §9.5, §9.13–9.15 | ✅ |
| P8 Teams | list/detail, workflow diagram | ✅ |
| P9 Workspace/billing/audit/Plus/Settings/auth | §9.16–9.20 | ✅ |
| P10 Polish/release | motion pass, dark audit, Hindi, a11y, perf, visual baselines, E2E | ◐ see below |

## P10 status detail

- Dark-mode audit: ✅ captures at 390/1280 (discover, detail, specimen).
- Hindi: **removed per owner direction (2026-12-08)** — UI is English-only;
  all externalized strings live in `messages/en.json` behind next-intl so a
  locale can return without component changes. Pseudo-locale pass dropped
  with it (was for Hindi-length verification).
- Accessibility: ✅ Lighthouse accessibility 100 (home, mobile, after
  hero-contrast + avatar-name fixes); jsx-a11y via eslint-config-next;
  keyboard journeys in E2E. Full axe-in-Playwright suite: ◐ (axe addon
  configured in Storybook; page-level axe runs owed).
- Performance: ◐ Lighthouse local run (mobile throttled, mock latency):
  Performance 48 (LCP 6.4s — splash gate + mock latency dominate;
  re-measure against the real backend), A11y 100, Best Practices 100,
  SEO 90. Route JS after code-splitting: auth routes ≤180KB ✓; data
  routes 186–235KB (framework 103KB + Query/Zod/Radix) — over the 180KB
  target, recorded honestly. Lighthouse CI: ⏸ (no GitHub remote yet).
- Visual regression: ✅ baselines for discover/agent-detail/workspace in
  `e2e/visual.spec.ts` (chromium-desktop, animations disabled; generate →
  verify green). Per-phase critique screenshots remain in
  `docs/design/review/`.
- E2E suite: ✅ Playwright journeys (browse, try-it, search, add-agent,
  keyboard, run console) — 24/24 across Chromium desktop/mobile,
  Firefox, WebKit.
- Storybook: ✅ installed + configured (a11y + links addons); stories
  for Button, AddButton (all states), Controls, Feedback/Sheet,
  AgentAvatar; `pnpm build:storybook` verified.
- Vaul sheets: ✅ mobile drag-to-dismiss (single detent, D-F11);
  desktop Radix dialogs unchanged.
- Sidebar icons: ✅ modernized per owner feedback (24px contemporary
  Phosphor glyphs, accent-tint active — D-F12; screenshot evidence).
- Loading logo: ✅ plain transparent mark on splash/loading (no black
  tile; soft shadow in light mode — owner direction).

## Screen inventory (§9) — all routed

Discover `/` · Agents `/agents` (+collections/categories) · Teams `/teams`,
`/teams/[slug]` · Tools `/tools`, `/tools/[slug]` · Search `/search` ·
Stories `/stories/[slug]` · Agent detail `/agents/[slug]` (+/permissions,
/versions, /reviews) · Run console `/runs/new`, `/runs/[id]` · Runs
`/workspace/runs` · Approvals `/workspace/approvals` · Compare `/compare` ·
Charts `/charts` · Leaderboards `/leaderboards` · Publisher
`/publishers/[slug]` · Workspace `/workspace` + sub-pages (agents, billing,
subscriptions, payment-methods, team, audit, privacy, notifications,
settings, wishlist) · Plus `/plus` · Auth `/sign-in`, `/sign-up`, `/forgot` ·
404/500/offline/suspended/mature-gate ✅ · Design specimen `/design`,
dev panel `/design/dev`.
