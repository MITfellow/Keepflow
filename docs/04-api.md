# 04 — API

The HTTP API is the single programmatic surface of AgentStore (the admin CLI shares domain packages but is not HTTP). `docs/openapi.yaml` is the **source of truth**; it is generated from the Zod schemas in `packages/contracts` (single definition, two outputs) and enforced by contract tests.

## 1. Conventions

- **Base path:** `/v1`. Breaking changes require `/v2`; within `v1` changes are additive only (new optional fields, new endpoints). Removed fields are a breaking change.
- **Content type:** `application/json; charset=utf-8` (except SSE: `text/event-stream`, exports: `text/markdown` / `application/pdf`).
- **Authentication:** session cookie (httpOnly, Secure, SameSite=Lax) for browser clients; `Authorization: Bearer <token>` for API tokens. Identity is resolved **server-side only**; no client-supplied user/workspace id is ever trusted — the workspace comes from the session/token scope.
- **CSRF:** all cookie-authenticated mutations require a valid CSRF token (double-submit + Origin check) — R-126. API-token requests are exempt (no ambient credentials) but origin-checked anyway.
- **Idempotency:** mutating billing/run/install endpoints accept an `Idempotency-Key` header (UUID). Duplicate keys within 24h return the original response with `Idempotency-Replayed: true`. Runs/installations also enforce resource-level uniqueness (R-129).
- **Errors:** stable envelope, no stack traces, no internal detail:

```json
{ "error": { "code": "validation_failed", "message": "Human-readable, safe.", "details": [{ "path": "input.prompt", "issue": "too_long" }], "requestId": "01J..." } }
```

Error codes are an enum in `packages/contracts`; unknown codes are a contract-test failure. HTTP status: 400 validation, 401 unauthenticated, 403 forbidden, 404 not found (also for cross-tenant — no existence leak), 409 conflict, 413 too large, 429 rate limited (+ `Retry-After`), 503 dependency unavailable (DB down), 500 generic.
- **Pagination:** list endpoints use keyset cursor (`?cursor=&limit=`, limit ≤100, default 20) returning `{ items, nextCursor, hasMore }`. Offset pagination only for small bounded admin lists. Every list is sorted by a documented stable key.
- **Rate limiting:** per-IP and per-identity buckets for auth, search, run creation, and external egress; 429 responses carry `Retry-After` and `X-RateLimit-Limit/Remaining/Reset`.
- **Validation:** every request parsed by a Zod schema at the boundary (R-015); unknown fields rejected (`strict` objects) — prevents mass-assignment surprises.
- **Sizing:** JSON bodies ≤ 256 KiB; multipart uploads have explicit per-type limits (R-120).
- **SSE:** see §4. Responses include `X-Request-Id` (also logged, structured, with workspace/actor where applicable — never secrets).
- **Versioning of data:** responses may include `"apiVersion": "v1"` on meta endpoints; clients must ignore unknown fields (documented forward-compat rule).

## 2. Endpoint inventory (v1 baseline)

Milestones mark when each group lands with its contract tests. The OpenAPI file carries the full schemas for the baseline set.

| Domain | Endpoints | M |
|---|---|---|
| Meta/health | `GET /healthz`, `GET /readyz`, `GET /v1/meta` (honest provider/config state: which integrations are configured) | M0 |
| Auth | `POST /v1/auth/signup`, `POST /v1/auth/login`, `POST /v1/auth/logout`, `GET /v1/auth/session`, `POST /v1/auth/passkeys/begin`, `POST /v1/auth/passkeys/finish`, `POST /v1/auth/totp/setup`, `POST /v1/auth/totp/verify`, `POST /v1/auth/recovery/request`, `POST /v1/auth/recovery/reset`, `GET /v1/auth/sessions`, `DELETE /v1/auth/sessions/:id` | M1 |
| Workspaces | `GET/POST /v1/workspaces`, `GET/PATCH /v1/workspaces/:id`, `GET/POST /v1/workspaces/:id/members`, `PATCH/DELETE /v1/workspaces/:id/members/:userId`, invites: `GET/POST .../invites`, `DELETE .../invites/:inviteId`, `GET/PATCH /v1/workspaces/:id/settings`, API tokens: `GET/POST /v1/workspaces/:id/tokens`, `DELETE .../tokens/:id` | M1 |
| Catalog | `GET /v1/agents` (filters: category, capability, pricing, verified, autonomy, sort, cursor), `GET /v1/agents/:slug`, `GET /v1/agents/:slug/versions`, `GET /v1/agents/:slug/permissions`, `GET /v1/publishers/:id`, `GET /v1/categories`, `GET /v1/tools`, `GET /v1/tools/:slug`, `GET /v1/teams`, `GET /v1/teams/:slug`, `GET /v1/editorial`, `GET /v1/editorial/:slug`, `GET /v1/charts/:kind`, `GET /v1/agents/compare?ids=` | M2–M3 |
| Search | `GET /v1/search` (q, type, filters, sort, cursor), `GET /v1/search/autocomplete` | M4 |
| Installations | `GET /v1/installations`, `GET /v1/agents/:slug/installation-draft`, `POST /v1/installations`, `PATCH /v1/installations/:id` (configure), `POST /v1/installations/:id/pause|resume`, `DELETE /v1/installations/:id`, `GET /v1/updates`, `POST /v1/updates/apply` | M9 (add) / M5 (read) |
| Grants | `GET /v1/agents/:slug/grants`, `PUT /v1/agents/:slug/grants` (re-approval flows), `GET /v1/agents/:slug/permission-review`, `POST /v1/workspaces/:id/kill-switch` | M5 |
| Runs | `POST /v1/runs`, `GET /v1/runs` (state, agent, date filters), `GET /v1/runs/:id`, `GET /v1/runs/:id/events` (SSE), `POST /v1/runs/:id/stop`, `POST /v1/runs/:id/rerun`, `GET /v1/runs/:id/export?format=md|pdf` | M7 |
| Trials | `POST /v1/agents/:slug/trials` (dry-run recorder; trial limits per manifest) | M9 |
| Audit | `GET /v1/audit?workspaceId=` (actor/action/date filters, `format=json|csv` export; CLI `audit verify` mirrors it) | M1 |
| Approvals | `GET /v1/approvals` (pending), `POST /v1/approvals/:id/decide` (decision: approve/edit/deny) | M5 |
| Schedules | `GET/POST /v1/schedules`, `PATCH/DELETE /v1/schedules/:id` | M9 |
| Reviews | `GET /v1/agents/:slug/reviews` (sort), `POST /v1/agents/:slug/reviews`, `PATCH/DELETE /v1/reviews/:id`, `POST /v1/reviews/:id/votes`, `POST /v1/agents/:slug/reports` | M10 |
| Billing | `GET /v1/billing/credits`, `GET /v1/billing/ledger`, `GET /v1/billing/invoices`, `GET /v1/plans`, `GET/POST /v1/billing/subscriptions`, `DELETE /v1/billing/subscriptions/:id`, `POST /v1/billing/topup`, `GET /v1/billing/payment-methods`, `DELETE /v1/billing/payment-methods/:id`, `POST /v1/redeem`, `POST /v1/webhooks/payments/:provider` (public, signature-verified) | M8 |
| Connections | `GET /v1/tools/:slug/connect` (returns authorize URL + state), `GET /v1/tools/callback` (OAuth redirect), `GET /v1/connections`, `DELETE /v1/connections/:id` | M6 |
| Notifications | `GET /v1/notifications`, `POST /v1/notifications/read`, `GET/PATCH /v1/notification-preferences` | M12 |
| Privacy | `POST /v1/me/export`, `POST /v1/me/delete` (confirmation token), `DELETE /v1/me/run-history` | M12 |
| Stats/trust | `GET /v1/agents/:slug/stats`, `GET /v1/leaderboards/:kind`, `GET /v1/publishers/:id/trust` | M10 |

Admin operations (CLI, not HTTP): `catalog import|rescan|suspend|unsuspend|takedown`, `editorial publish|unpublish`, `reports list|triage|resolve`, `evals run`, `keys trust|revoke`, `audit verify`, `db backup|restore`. Every CLI action writes an audit event with actor `admin-cli` (R-016).

## 3. Auth endpoint specifics

- `signup`: `{ email, password }` → creates user + personal workspace; generic responses to limit enumeration (timing-safe compare; identical error for unknown email vs wrong password on login).
- `login`: password → session (rotate on success); when TOTP enrolled returns `{ status: "two_factor_required", challengeId }` (OpenAPI `LoginResponse`) — second call `POST /v1/auth/login` with `challengeId + code`.
- Passkeys: `begin` returns WebAuthn challenge bound to origin, single-use, 2-min TTL; `finish` verifies attestation/assertion, stores credential.
- Recovery: `request` always returns 202 (no enumeration); when SMTP unconfigured → response includes `"emailConfigured": false` and the UI shows the honest state (R-005).
- All auth endpoints rate-limited per IP + per account (R-007) with generic 429/401 shapes.

## 4. Run event stream (SSE)

`GET /v1/runs/:id/events` — `text/event-stream`, `X-Accel-Buffering: no`, heartbeat every 15s, supports `Last-Event-ID` resume.

| Event | Data |
|---|---|
| `state` | `{ runId, state, at, reason? }` — every transition |
| `step` | `{ runId, seq, kind: plan\|tool\|observation\|draft\|final, display, redacted: true }` |
| `cost` | `{ runId, costMinor, currency, tokens }` (metered increment) |
| `approval` | `{ runId, approvalId, request, expiresAt }` — console renders dialog |
| `error` | `{ runId, code, message }` safe codes only |

Event ids are monotonic per run (`seq`), so reconnect + `Last-Event-ID` never duplicates or drops terminal state (R-094). The stream is workspace-scoped: a run id from another tenant yields 404, not an empty stream.

## 5. Conformance

- **Generation:** Zod schemas → Fastify route registration → OpenAPI document (checked-in `docs/openapi.yaml` regenerated by `pnpm openapi:gen`; CI fails if regeneration produces a diff).
- **Contract tests:** every endpoint's responses validated against the spec; invalid inputs fuzzed (generated from the schema) must return schema-valid errors (R-030, R-201).
- **Consumer check:** `apps/web` uses a typed client generated from the same spec — no hand-written fetch types.
