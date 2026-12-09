# @agentstore/ui

Shared design system for AgentStore (storefront, Developer Portal, Review
Console), extracted from `apps/web` in stages (docs/portal/02-architecture.md
§7.3). **Stage 1 = tokens + primitives.** `apps/web` still owns the runtime
tokens and components until a migration tranche proves the Playwright visual
baselines identical — this package changes nothing in the storefront yet.

## Consuming

Source-first, mirroring `@agentstore/contracts`: `main`/`exports` point at
`src/index.ts`, so hosts must transpile the package (Next.js:
`transpilePackages: ["@agentstore/ui"]` alongside `@agentstore/contracts`).

Import styles once, in the host root layout, in this order:

```ts
import "@agentstore/ui/tokens.css";
import "@agentstore/ui/ui.css";
```

Components import no CSS themselves. React 19 is a peer dependency
(`^19.1.0`, matching `apps/web`); the package has zero runtime dependencies
(plain CSS on token variables — no Tailwind, Radix, or icon font required).

Dark theme: set `.dark` on `<html>` (storefront pattern, see
`apps/web/src/lib/theme.ts`) or `[data-theme="dark"]` (portal pattern,
docs/portal/11-ux.md §5). Both are defined in `tokens.css` with identical
values; the host still runs the before-paint init that consults
`prefers-color-scheme`. Density for tables: `density="comfortable" | "compact"`
(rendered as `data-density`, 11-ux §4).

## Components (Stage 1)

- `Button` — primary/secondary/danger/tonal/plain/destructive-plain,
  small/medium/large (28/36/48px), `loading`. Primary actions use `large`
  for the 44px floor. No `asChild` yet (web used Radix Slot).
- `TextField`, `TextArea`, `Select`, `Checkbox` — label above,
  hint/`helperText`, error with icon + `aria-describedby`/`aria-invalid`,
  required spelled "(required)". Native controls throughout.
- `Badge` + `StatusDot`, `LISTING_STATUS_META` — dot + label tones for the
  §8 status vocabulary; never filled pills.
- `Skeleton`, `Spinner`, `ProgressBar`, `ProgressRing`.
- `ToastProvider` + `useToast` (48px pill, `role="status"`, web parity).
- `Modal`, `ConfirmDialog` — lite dialog (Esc, Tab trap-lite, autofocus via
  `[data-autofocus]`, focus restore). No Radix/Vaul/portal in Stage 1.
- `DataTable` — columns config, `aria-sort` cycling, skeleton loading,
  empty/no-results/error slots, `data-density`. Rows arrive pre-sorted
  (portal sorts server-side; sort lives in the URL).
- `StatusTimeline` — append-only stages with actor, timestamps, explanation,
  and `<details>` expansion.

## Storybook

```powershell
pnpm --filter @agentstore/ui storybook        # dev server on :6006
pnpm --filter @agentstore/ui build:storybook  # static build
pnpm --filter @agentstore/ui typecheck        # tsc --noEmit
```

Framework is `@storybook/react-vite` 11.0.3 (same Storybook version line as
`apps/web`, which uses `@storybook/nextjs` because it is a Next app; this
package has no Next app, so Vite is the equivalent). Stories live in
`src/stories/*.stories.tsx` and cover default/disabled/loading/error,
dark (`.dark` and `[data-theme="dark"]`), and density states.

## Known gaps (Stage 1 follow-ups)

- Modal has no portal, backdrop animation, or full roving focus; mount at
  page top level where fixed positioning cannot be clipped.
- DataTable lacks column chooser/resizing, bulk selection, cursor
  pagination, virtualization (>200 rows), export, and the ≤767px stacked-row
  transform (§6.2/6.3/6.7/6.11/6.12/6.13) — Stage 2.
- No `AgentAvatar`, `Sheet`, `Chip`, `Switch`, `Slider`, `SegmentedControl`
  extraction yet (web owns them until the migration tranche).
- Storybook Fast Refresh: `vite` 7 is present; add `@vitejs/plugin-react`
  v5 only if the coordinator wants HMR polish after central install.
