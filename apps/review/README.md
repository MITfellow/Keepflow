# AgentStore Review Console (`apps/review`) — internal only

> **INTERNAL ONLY — never deploy publicly** until reviewer SSO/OIDC,
> hardware-key (WebAuthn/FIDO2) enrollment, and an internal-only network
> policy land in D6. Deploying this app on a public host before then
> would expose the review surface with no real authentication behind it.
> Reviewers must never see consumer data or publisher secrets; evidence
> is shown sandboxed and redacted (brief §12.7).

## What this is (D0 shell)

A server-rendered Next.js shell with honest gates and **no fake data**:

- `/` — review queue: states plainly that no queue is connected yet.
- `/sign-in` — gate page: SSO + hardware-key sign-in is not configured;
  the button is disabled. D6 wires the IdP and enrollment, checked
  server-side on every `/dev/v1` review call. There is deliberately no
  admin-flag or password-only shortcut (roadmap D6 entry gate).
- `/decisions`, `/appeals`, `/strikes`, `/reports` — placeholder pages
  with honest empty states; each links back to the queue.

No cases, counts, SLA figures, or decisions are shown, because none are
connected. Anything that would imply live data is intentionally absent.

## Run

From the repo root (after the coordinator's central `pnpm install`):

```powershell
pnpm --filter @agentstore/review dev      # http://localhost:3301
pnpm --filter @agentstore/review build
pnpm --filter @agentstore/review typecheck
pnpm --filter @agentstore/review lint
```

Dev port: **3301**. Production mode is Next.js server mode (no static
export) — D6 needs per-reviewer server-side authorization, so pages must
not be prerendered. `next.config.ts` sets `noindex`, `nosniff`,
`no-referrer`, and a baseline CSP on every route.

## Scope and non-goals (D0)

- In scope: internal shell, navigation to real placeholder routes,
  honest not-connected states, secure-by-default response headers.
- Out of scope: queue/SLA/case pages, sign-in wiring, any `/dev/v1`
  calls, shared `packages/ui` components (token values are copied
  locally into `globals.css` until the D0 extraction lands).

## D6 entry gate (do not bypass)

`apps/review` cannot take its first live decision until every reviewer
session proves SSO/OIDC identity **plus** a hardware-key enrollment
claim, enforced server-side (`requireReviewer`) on every review call.
See `docs/portal/12-roadmap.md` (D6) and `docs/portal/11-ux.md` §12.9.
