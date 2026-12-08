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
- Hindi: ◐ shell/navigation/headings localized and verified live;
  remaining literal strings in newer screens tracked for externalization.
- Pseudo-locale pass: ⏸ deferred (recorded; layouts use flexible
  wrapping/truncation rules verified at Hindi lengths).
- Accessibility: ◐ semantic landmarks, focus rings, labels, live
  regions, keyboard paths implemented and spot-checked; axe runs inside
  lint (jsx-a11y via eslint-config-next). Full axe-in-Playwright suite ⏸.
- Performance: ◐ First Load JS 148KB shell routes (budget 180KB);
  Lighthouse CI ⏸ (no remote yet).
- Visual regression: ◐ screenshot evidence per phase in
  `docs/design/review/`; automated baselines ⏸.
- E2E suite: ⏸ Playwright specs are the next investment (journeys listed
  in brief §14); manual browser verification done per phase instead.
- Storybook: ⏸ install deferred for disk at the time (D-F7); specimen
  page + dev panel carry component review meanwhile.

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
