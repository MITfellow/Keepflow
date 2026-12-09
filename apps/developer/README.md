# Developer Portal (`@agentstore/developer`)

D0 shell only — see `docs/portal/11-ux.md` §1–§3 (UX spec) and
`docs/portal/12-roadmap.md` §D0 (roadmap).

## What this is

A Next.js (App Router, TypeScript strict) app shell for the Developer Portal:
a 248px desktop sidebar, a 64px tablet rail, and a mobile sheet nav behind a
`<details>` menu button; a topbar with a breadcrumbs stub, a static
**Test mode** chip, and disabled **Notifications** / **Profile** placeholders;
and honest empty-state placeholder routes for every nav destination
(Overview, Agents, Tools, Teams, Releases, Submissions, Preview channels,
Analytics, Reviews, Support, Finance, Earnings, Payouts, Tax, Build,
CLI and tokens, Webhooks, Studio, Docs, Settings, Join).

No fake data: every page either says what will appear there, links to
`/join`, or shows a disabled primary action with its reason. The Overview
get-started checklist is fully unchecked; Analytics says "Not enough data
yet". Prices, counts, and statuses are never invented.

## What is intentionally not wired

- **Auth, organizations, roles, two-factor** — land in **D1**. The org
  switcher therefore reads "No organization yet" and links to `/join`.
- **Org-scoped URLs** (`/:orgSlug/...`, 11-ux §3) — D0 routes are flat
  placeholders; tenancy arrives with D1. The breadcrumbs stub ("Overview")
  becomes org → section → entity then.
- **Command palette (⌘K, §2)** — omitted in D0 (no fake palette trigger).
  It needs org agents/releases data, so it lands with D2.
- **Notifications panel, profile menu** — rendered as disabled shell
  placeholders (allowed for not-yet-built areas in the shell milestone,
  and marked with a code comment in `layout.tsx`). Notifications land with
  the outbox consumers (D3/D11); the profile menu with auth (D1).
- **Test mode chip** — static in D0 because no org exists yet. It becomes
  org-driven (and never dismissible per-screen) with finance in D9.
- **Active nav state** — not faked in D0; `aria-current="page"` lands with
  org-scoped routing so it can be derived from the real path.
- **Any `/dev/v1` API calls, payments, sandbox/`run` actions** — none exist
  in this shell.

## Shared UI dependency status

`packages/ui` did **not** exist when this shell was scaffolded (checked
2026-12-09; another agent was building it concurrently). So this app does
not depend on `@agentstore/ui` yet: the shell is plain CSS in
`src/app/globals.css`, using token **values** copied from
`apps/web/src/design/tokens.css` plus the SF-style system font stack shared
with `apps/marketing`.

**Swap point:** when `packages/ui` lands, (1) add
`"@agentstore/ui": "workspace:*"` to `dependencies` and
`transpilePackages: ["@agentstore/ui"]` to `next.config.ts`, (2) import its
tokens in `globals.css` instead of the copied values, and (3) replace the
shell classes (`sidebar`, topbar, buttons, `EmptyState` in
`src/components/EmptyState.tsx`) with the extracted `packages/ui`
components tranche by tranche. Do not copy storefront pages into this app.

## Stack decisions

- Mirrors `apps/marketing` package scripts/deps (with an added `start`
  script), but uses **web-style server mode** in `next.config.ts`, not
  marketing's static `output: "export"`: the portal is a server app
  (org-scoped routing and auth land in D1).
- Port **3300** for `pnpm dev` (marketing uses 3200).

## Run (after the coordinator's central install)

```bash
pnpm install                                        # repo root — do not run per-app installs
pnpm --filter @agentstore/developer dev             # http://localhost:3300
pnpm --filter @agentstore/developer typecheck
pnpm --filter @agentstore/developer lint
pnpm --filter @agentstore/developer build
```

Density: Comfortable is the D0 default (`--row-height: 44px`,
15px/22px dense type — 11-ux §4). Compact mode comes later.
