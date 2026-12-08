# P9 critique — Workspace, billing, auth, utility screens

Date: 2026-12-08. Captures: `workspace/` (390: hub, billing, sign-in, plus).

## Verified

- Hub: profile + credits + plan chip, updates module with
  review-permissions path, grouped lists (Agents/Billing/Workspace/App),
  pending-approvals count badge, destructive "Stop all agents".
- Sign-in: logo tile wordmark, passkey primary (capability-gated),
  inline errors, plain links. No third-party logos.
- Mobile workspace opens as a full-height sheet from the avatar
  (same WorkspaceHub content as the page).

## Round 1 problems found and fixed

1. **Stale-server screenshots** again showed the default Next 404 —
   process lesson applied (kill by command line, verify via DOM).
2. **Suspended/mature states** were missing from the detail page:
   added unavailable banner + disabled action, and the mature-content
   gate sheet (session-scoped confirmation).

## Known limits

- Team members/invites are mock-local state (no team API in backend
  contract yet); subscriptions/payment methods persist in mock storage.
- Offline banner + re-auth sheet are implemented; re-auth triggers are
  manual (dev panel) until a real session layer exists.
