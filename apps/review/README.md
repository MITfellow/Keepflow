# AgentStore Review Console (`apps/review`) — internal only

> **INTERNAL ONLY — never deploy publicly** until reviewer SSO/OIDC,
> hardware-key (WebAuthn/FIDO2) enrollment, and an internal-only network
> policy land in D6. Deploying this app on a public host before then
> would expose the review surface with no real authentication behind it.
> Reviewers must never see consumer data or publisher secrets; evidence
> is shown sandboxed and redacted (brief §12.7).

## What this is

A Next.js review console shell with honest gates and **no fake data**.
Live data comes from the session-cookie `/dev/v1/review/...` API
(`src/lib/reviewApi.ts`); when the service is unreachable or a deployment
has not connected an endpoint, the page says so instead of showing an
empty list.

- `/` — review queue: submitted versions with age, widening and
  missing-eval flags, and eval scores. Opening a case shows its manifest
  summary and the decision form; every mutation first prompts for a
  hardware key (WebAuthn step-up) and server refusals are shown verbatim.
- `/sign-in` — reviewer session state derived from the service's own
  refusals. Hardware-key registration opens a plain-language explainer
  panel first; the browser prompt runs only from its Continue button.
  There is deliberately no admin-flag or password-only shortcut.
- `/decisions` — explains that decision history is per-case in the queue
  (no global list endpoint in this deployment) and links back to it.
- `/appeals`, `/strikes`, `/reports` — triage lists with honest
  empty / not-connected / error states. Reports show due dates with an
  Overdue badge (worded, not color-only) and never show reporter
  identity.

Counts shown on these pages are derived from the items loaded on that
page only; nothing implies a live global total.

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
