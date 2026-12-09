# 04 — Developer Portal API (`/dev/v1`)

Status: planning draft (docs + OpenAPI only; no routes yet). Companion:
`openapi-dev-v1.yaml` (OpenAPI 3.1, source of truth for shapes),
`03-data-model.md` (entities/invariants). Consumer `/v1` conventions in
`docs/04-api.md` apply unless a delta is stated here.

## 1. Conventions

- **Base path `/dev/v1`.** REST resource URLs, plural nouns, ids are `uuid`
  (opaque; never sequential). Breaking changes require `/dev/v2`; within
  `dev/v1`, changes are additive only.
- **OpenAPI is the contract.** `docs/portal/openapi-dev-v1.yaml` is hand-
  authored for planning; at implementation it is generated from Zod schemas in
  `packages/contracts` (same single-definition rule as `/v1`); a CI diff
  gate is planned — no CI diff step today (CI runs web verify + API typecheck/test + storybook only) — and a **typed client is generated** from it for the portal web app —
  no hand-written fetch types. Every endpoint's responses are contract-tested;
  fuzzed invalid inputs must return schema-valid errors.
- **Content type** `application/json; charset=utf-8` (except SSE
  `text/event-stream`, uploads §5). JSON bodies ≤256 KiB; unknown fields
  rejected (strict Zod) — prevents mass assignment (e.g. client-supplied
  `organization_id`, `state`, balances are ignored-or-422, never trusted).
- **Identity is server-resolved.** The org/roles come from the session or
  token scope, never from the body/path alone: a path org id that differs
  from the caller's membership yields **404** (no existence leak, same rule
  as cross-workspace `/v1`), insufficient role yields **403**.
- **Errors: `application/problem+json`** (RFC 9457), stable machine codes:

  ```json
  {
    "type": "https://docs.agentstore.dev/problems/validation_failed",
    "title": "Request validation failed",
    "status": 422,
    "code": "validation_failed",
    "detail": "Human-readable, safe. What happened and how to fix it.",
    "docs_url": "https://docs.agentstore.dev/errors/validation_failed",
    "instance": "/dev/v1/organizations/…/listings",
    "request_id": "01J…",
    "fields": [{ "path": "manifest.version", "issue": "semver_not_greater", "message": "…" }]
  }
  ```

  `code` values are a closed enum in `packages/contracts`; unknown codes fail
  contract tests. Status map: 400 malformed, 401 unauthenticated, 403
  forbidden, 404 not found/cross-tenant, 409 conflict (ETag/idempotency/state),
  412 precondition failed (If-Match), 413 too large, 422 validation/semantic,
  429 rate limited (+`Retry-After`), 503 dependency unavailable, 500 generic.
  No stack traces or internals ever leak. This `problem+json`
  (RFC 9457) envelope is the canonical `/dev/v1` envelope and is distinct
  from the storefront `/v1` `{error:{}}` envelope — clients must not expect
  either shape on the other surface.
- **Idempotency:** every mutating POST/PATCH/DELETE
  **requires** `Idempotency-Key: <uuid>` (client-generated). Replay within
  24h returns the original response with `Idempotency-Replayed: true`;
  different body with the same key ⇒ 409. Money mutations additionally rely
  on DB-level keys (existing `0016` partial-unique). Upload-session creation
  is idempotent by key (§5).
- **Optimistic concurrency:** editable resources (drafts, listings, pricing
  plans, tokens) return `ETag: "<version>"`; PUT/PATCH require `If-Match`;
  mismatch ⇒ 412. Draft autosave (§3) is built on this.
- **Pagination: keyset cursor everywhere.** `?cursor=&limit=` (limit ≤100,
  default 20) ⇒ `{ items, nextCursor, hasMore }` with **no total**
  (clients must not expect `of {total}` counts). Offset pagination only for
  small bounded admin lists (none in portal v1). **Stable sort:** every list
  documents one sort key (default `created_at` desc, tie-break `id`);
  `?sort=` accepts only allow-listed keys, unknown ⇒ 422. Filters are exact
  match unless documented; cursors are opaque and tamper-evident (signed).
- **Field selection:** `?fields=name,state` returns a sparse projection;
  unknown field names ⇒ 422 (no silent full-object fallback).
- **Rate limiting:** per-IP + per-identity (user/token) buckets, stricter for
  auth/token-money endpoints. Every response carries
  `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`
  (token-bucket seconds); 429 carries `Retry-After`. Limits are config, not
  code (validated env), and published in the docs per endpoint class.
- **Request ids:** `X-Request-Id` on every response; structured logs carry
  `request_id`, `organization_id`, `actor` — never secrets/PII (audit rule I7).
- **Versioning/deprecation:** within `dev/v1`, additive only. A field/endpoint
  marked deprecated stays functional for **≥6 months** after deprecation
  notice (announced via `Sunset` header + changelog + `advisories`-style
  notice), then removal requires `/dev/v2`. Response `Deprecation`/`Sunset`
  headers (RFC 9745) on deprecated surfaces. Clients must ignore unknown fields.

## 2. Authentication & authorization

| Mechanism | Use | Rules |
|---|---|---|
| Session cookie (httpOnly, Secure, SameSite=Strict) + CSRF token | Portal web UI (browser) | Strict is a portal/review hardening delta — the platform today uses Lax — and applies to portal and review sessions. All cookie-authenticated mutations require CSRF token (double-submit + Origin check) — same as `/v1` R-126. Session resolves user → `organization_members` server-side per request. |
| Scoped API tokens (`Authorization: Bearer …`) | CI, scripts, integrations | Issuance/revocation in portal (`/dev/v1/organizations/{id}/tokens`); canonical closed scopes `agents:read`, `agents:write`, `releases:submit`, `analytics:read`, `finance:read`, `support:write`, `webhooks:manage`, `audit:read`, plus `runs:execute`; expiry default 90 days, max 365 days; creation requires Admin+ (`finance:read` creation requires Owner+step-up); hash-only storage; last-used tracking. Tokens are **exempt from CSRF** (no ambient credential) but Origin-checked anyway. Token scope ⊆ grantor at issuance. |
| OIDC token exchange (CI) | GitHub Actions etc. (no stored secrets) | Provider-asserted identity (issuer/audience/subject allow-listed per org) exchanged for a short-lived (≤10 minutes) scoped token via `POST /dev/v1/auth/oidc/exchange` (deferred to its milestone — see §7). Exchange always re-checks org membership claims; replayed `jti`/expired assertions rejected. |

Authorization: role matrix in `03-data-model.md` §2 enforced server-side on
every route (deny by default). Cross-tenant ids ⇒ 404. Money endpoints
require `billing`/`owner`; member admin requires `admin`/`owner`; token
creation requires Admin+, with `finance:read` scope creation requiring
Owner+step-up (scope ⊆ grantor). All denials are audited (`result=denied`).

## 3. Drafts, releases and the upload protocol

**Draft autosave:** `PUT /dev/v1/listings/{listingId}/draft` with
`If-Match: "<version>"` and a manifest-shaped body (validated by
`packages/contracts` on every save — invalid ⇒ 422 with `fields[]`, previous
draft untouched, autosave client keeps local copy to retry). Response echoes
new `ETag`. Debounced client (≥2s) recommended; server accepts any rate
within limits.

**Release creation:** `POST /dev/v1/listings/{listingId}/releases` (idempotent)
with `{ semver, manifest, changelog }` → creates `draft` release. Semver
rules (I2) and checks (manifest/semver/permissions/signing) run async;
`POST …/releases/{id}/submit` moves the release through
validating/scanning/evaluating into `in_review` when required checks pass. Live progress via SSE (§4).

**Resumable multipart uploads** (upload endpoint ≤512 MiB for all kinds —
package artifacts, assets, fixtures; threshold: direct single-PUT ≤10 MiB,
multipart above; the RELEASE package ceiling is separate, see below):

1. `POST /dev/v1/uploads` `{ kind, listingId?, sizeBytes, sha256, contentType }`
   + `Idempotency-Key` ⇒ `{ uploadId, partSize, parts: [{partNumber, url,
   expiresAt}] }` (presigned part URLs, 15-min expiry, scoped to this upload).
   Server validates size/content-type allow-list at initiation; `kind=package`
   rejects >512 MiB with 413 + `fields[]`.
2. Client uploads parts directly to object storage (never through the API),
   then `POST /dev/v1/uploads/{uploadId}:complete` `{ parts: [{partNumber,
   etag}] }` ⇒ server assembles/verifies SHA-256, moves object to quarantine
   prefix, enqueues scanning in an **isolated worker** (no network egress,
   resource-capped sandbox — same boundary as agent execution).
3. Worker: type-sniffing (magic bytes must match declared type; archives
   scanned for traversal/link bombs per `docs/05` §1), antivirus scan,
   size re-check, manifest extraction/validation for packages. Result lands
   on `release_artifacts.scan_state` / `listing_assets.state`; failure ⇒
   object purged, `code: upload_scan_failed` with safe detail. Uploads are
   resumable: `GET /dev/v1/uploads/{id}` returns uploaded-part bitmap so a
   crashed client resumes by re-requesting presigned URLs for missing parts
   (`POST …/{id}:parts` refresh). Abandoned sessions expire in 24h (job purges).

Package limits — DECIDED: the upload endpoint is resumable and accepts
≤512 MiB, but the RELEASE package ceiling is 50 MiB compressed / 200 MiB
uncompressed / 2000 entries / 100:1 ratio (`docs/05`), enforced at release
validation (an over-ceiling release package is rejected even if its upload
succeeded). Path/link rules as in `docs/05`. Per-kind caps:

| Upload `kind` | Endpoint cap | Validation ceiling |
|---|---|---|
| `package` (release artifact) | ≤512 MiB resumable upload | Release ceiling: 50 MiB compressed / 200 MiB uncompressed / 2000 entries / 100:1 |
| `asset` (icon/screenshot/video/banner) | ≤512 MiB resumable upload | Per-kind asset limits in `docs/05`/listing validation |
| `fixture` (eval fixtures) | ≤512 MiB resumable upload | Per-kind fixture limits in `docs/05`/suite validation |

## 4. SSE release events

`GET /dev/v1/releases/{id}/events` — `text/event-stream`,
`X-Accel-Buffering: no`, heartbeat comment every 15s, `Last-Event-ID` resume.
Event ids are monotonic per release (check-attempt sequence). Reconnecting
with `Last-Event-ID` replays missed events without duplicates; unknown/stale
ids replay from the retained buffer start (documented retention 24h, then
snapshot via `GET …/releases/{id}`).

| Event | Data |
|---|---|
| `check` | `{ releaseId, checkId, kind, status, summary }` |
| `state` | `{ releaseId, state, at }` — every transition |
| `review` | `{ releaseId, outcome?, message? }` — public parts only |
| `rollout` | `{ releaseId, step, state }` |
| `error` | `{ releaseId, code, message }` — safe codes only |

Cross-tenant release id ⇒ 404 (never an empty stream). Internal reviewer
notes (`internal_note`) never appear in any event.

## 5. Money, analytics, engagement endpoints (shape summary)

Full shapes in `openapi-dev-v1.yaml`. Money reads (`earnings`, `statements`,
`payouts`) are read-only over `/dev/v1` (payout *requests* in a later
milestone, idempotent POST). Analytics: `GET …/analytics?metric=&grain=&from=&to=`
returns rollup cells with the I6 suppression rule applied (`suppressed: true`,
values omitted) — never raw small-cell counts. Reviews list merges consumer
`reviews` with publisher `review_responses`; posting a response is an
idempotent POST (one live response per review). Support threads/messages,
incidents, advisories, webhooks (CRUD + `POST …/webhooks/{id}:test`),
signing keys, audit list (org-scoped view over the hash chain; export CSV in
a later milestone) follow the same envelope/idempotency/cursor rules.

Webhooks we *send*: signed (`AgentStore-Signature`), stable `event_id` for
receiver dedupe, backoff to dead-letter (see `03-data-model.md` §8). Test
delivery posts the same envelope with `data.test: true`.

## 6. Conformance

- Zod (`packages/contracts`) → Fastify routes → OpenAPI generated
  (`pnpm openapi:gen` equivalent for dev) — CI diff gate is planned (no CI
  diff step today: CI runs web verify + API typecheck/test + storybook only).
- Contract tests validate every response; property tests cover pagination
  stability, ETag conflicts, idempotency replay, k≥10 suppression, semver
  monotonicity. Cross-tenant tests attempt every org-scoped route with a
  foreign org id (generated from the table inventory, like RLS tests).
- Portal web app consumes the **generated typed client** only.

## 7. Deferred per milestone (extensions not in this OpenAPI revision)

| Milestone | Adds beyond this spec |
|---|---|
| D1 Identity (formerly M-P1) | `sso_connections` CRUD + SAML/OIDC login flows; `POST /dev/v1/auth/oidc/exchange`; TrustedPublisher tier effects on review SLA. (Schema in `03` §2; endpoints land with the identity milestone.) |
| D2/D3/D6 Catalog/releases (formerly M-P2) | Custom roles/permissions admin; preview channel tester invites (`preview_testers` email flow); team/tool listing kinds beyond agents if data shape diverges. |
| D8/D9 Money (formerly M-P3) | Payout request POST (`POST …/payouts`, idempotent), dispute evidence upload, statement CSV/PDF export, reserve release scheduling surface. |
| D11 Engagement (formerly M-P4) | Audit CSV export, alert-rule evaluation webhooks beyond email (already specced), status-page component model, shared-run redaction view endpoint. |

Until a milestone lands, its endpoints return 404 with code
`endpoint_not_yet_available` (documented, contract-tested) rather than being
absent — clients can feature-detect honestly.

## 8. Open questions (need owner decision before implementation)

- **Q1 — RLS truth (DECIDED).** `docs/03-data-model.md` §2 claims workspace RLS
  policies; a 2026-12-09 scan of `apps/api/drizzle/*.sql` found none — no
  policies exist. Migration 0017 audits/fixes both: it adds workspace *and*
  org policies in one tested pass.
- **Q2 — Listing kinds.** `03` §3 keeps `agents`/`tools`/`teams` as backing
  tables behind `listings`. Confirm tools/teams listings reuse those tables
  (vs. a unified `listing_items` table) before 0018. Recommendation: reuse.
- **Q3 — Tax/payout/KMS.** Provider (Stripe Connect vs other), envelope-
  encryption KMS, and field-level column-grant mechanics for
  `tax_profiles`/`payout_accounts`. Blocks 0019.
- **Q4 — Token tables.** Consumer workspace `api_tokens` (sketched in
  `docs/03` §1.1, not implemented per platform facts) vs publisher
  `api_tokens` (`03` §2): confirm separate tables/scopes (recommended) so a
  leaked consumer token can never gain publisher rights.
- **Q5 — Package ceiling (DECIDED).** Upload endpoint is resumable ≤512 MiB;
  the RELEASE package ceiling is 50 MiB compressed / 200 MiB uncompressed /
  2000 entries / 100:1 (`docs/05`), with per-kind caps in §3. (Whether
  code-kind packages are in the first portal milestone or manifest-only
  first remains open.)
