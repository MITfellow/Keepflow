# AgentStore — frontend (apps/web)

The consumer-facing storefront for AgentStore, an app store for AI agents.
Built to the Frontend/UI Master Build Prompt: tokens → primitives → shell →
screens, with a typed API contract and a mock implementation that can be
swapped for the real backend without UI changes.

## Quick start

Requires Node 22+ and pnpm 10+.

```bash
pnpm install
pnpm dev          # http://127.0.0.1:3000
```

Design system specimen: http://127.0.0.1:3000/design
Mock controls (slow/failing/offline): http://127.0.0.1:3000/design/dev

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Dev server (hot reload) |
| `pnpm build` | Production build |
| `pnpm start` | Serve the production build |
| `pnpm lint` | ESLint incl. token-discipline rules (no raw hex, no arbitrary values) |
| `pnpm typecheck` | `tsc --noEmit` (strict + noUncheckedIndexedAccess) |
| `pnpm test` | Vitest: content QA + run-reducer tests |
| `pnpm verify` | lint + typecheck + test + build |

## Mock → real backend

The UI talks to one typed contract (`src/lib/api/contract.ts`, Zod schemas
mirroring `docs/openapi.yaml`) through a single HTTP client
(`src/lib/api/client.ts`). Two implementations exist behind the same URLs:

- **Mock (default):** MSW handlers in `src/mocks/` serve a deterministic
  seeded catalog (86 agents, 30 teams, 40 tools, 15 publishers, 20 stories,
  210 reviews) and a scripted run simulator. Mutations persist to
  `localStorage`. Set `NEXT_PUBLIC_API_MODE=mock` (default).
- **Real:** set `NEXT_PUBLIC_API_MODE=real` and
  `NEXT_PUBLIC_API_BASE_URL=https://api.example.com`. The MockProvider does
  not start the worker; the same client calls hit the real `/v1` API.
  No UI code changes.

Run streaming in mock mode plays scripted events (`src/mocks/simulator.ts`)
through the same pure reducer the real SSE/WS stream will feed
(`src/lib/run-reducer.ts`, unit-tested).

## Architecture

```
src/
  app/            routes (every screen has its own URL)
  design/         tokens.css (single source of truth), globals.css (type scale)
  components/
    ui/           primitives (Button, AddButton, Sheet, controls, feedback)
    patterns/     composed (Shelf, SectionHeader, Charts, GroupedList)
    domain/       agent-specific (AgentRow/Card, Permissions, RunTimeline…)
    shell/        AppShell (sidebar/rail/tab bar, collapsing header, splash)
  features/       (reserved)
  lib/            api client+contract+hooks, formatters, avatar/theme/store
  mocks/          MSW handlers, seeded fixtures, run simulator (mock only)
  messages/       en.json / hi.json (next-intl)
```

Design law is enforced by lint: raw hex colors and arbitrary Tailwind
values are banned outside `src/design/`. Every color/size/duration comes
from tokens (`src/design/tokens.css`, exact values from the design brief).

## Known limitations (honest list)

- The web package **defaults to the mock backend**. A real Fastify +
  PostgreSQL backend exists in `apps/api` (M14); set `NEXT_PUBLIC_API_MODE=real`
  and `NEXT_PUBLIC_API_BASE_URL`. Some surfaces (identity, runs, approvals,
  billing mutations) are still mock-routed in real mode — verify a path is
  real before relying on it.
- Storybook is installed and its build is verified (P10); D-F7 in
  `docs/design/decisions.md` is superseded. The `/design` specimen remains
  the in-app token reference.
- Full string externalization: shell + main flows use next-intl (EN/HI);
  some newer screens still carry literal English strings (tracked in
  `docs/design/feature-checklist.md`).
- Cannot test on physical iOS devices or real screen readers here:
  WebKit emulation + axe-style checks only (Vitest/ESLint jsx-a11y via
  eslint-config-next). Firefox/WebKit are installed; cross-browser journeys
  and axe checks run in Playwright (P10/M14). Physical-device and real
  screen-reader testing remains unverified.
- Team installs are per-member (each agent reviewed individually). Team
  plans and workspace billing shipped with backend M8/M11.
- PDF export uses the browser print flow in mock mode.

See `docs/design/` for principles, decisions, critique evidence, and the
feature checklist mapped to the build brief.
