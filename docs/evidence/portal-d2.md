# Portal D2 — Agents and listings (2026-12-10)

Gate: root `pnpm verify` **exit 0** with `DATABASE_URL` set (log `root-verify-d2.log` this session), plus a live end-to-end smoke against the running API + Developer Portal.

## Delivered

- **Migration 0019** (`0019_d2_listings.sql` + down): `publishers.organization_id` (nullable FK, restrict) + index; `listing_preview_tokens` (org/agent FKs, version, SHA-256 token hash unique, expiry, revoked_at, created_by); lax-default RLS policies on both tables. Applied to dev DB; down/up cycle verified clean.
- **Backend** (`apps/api/src/catalog/devListings.ts`, `apps/api/src/routes/devAgents.ts`):
  - `POST /dev/v1/organizations/:orgId/agents` — wizard create; organization publisher resolved/created (slug collision with other/unowned publisher → 409); template manifest passes the strict `validatePackage`; version starts `draft`; audit `dev_agent.created`.
  - `GET .../agents`, `GET .../agents/:slug` — org-scoped reads (non-member/cross-org → 404, no existence leak).
  - `PUT .../agents/:slug/versions/:version` — autosave with `baseContentHash` semantics: same hash → no-op 200 `unchanged`; stale base → 409 `draft_conflict`; non-editable state → 409 `version_immutable`; validator failures → 422 with stable codes in `fields[]`.
  - Preview tokens: mint (write roles only, TTL 1–15 min enforced), revoke, public resolve `GET /dev/v1/preview/:token` → `{preview:true,state,version,manifest}` with the real publisher substituted. Plaintext shown once; only SHA-256 stored.
  - Roles: read = any member; write = owner/admin/developer (readonly PUT/mint → 403, asserted).
- **Frontend** (`apps/developer`): `/agents` list, `/agents/new` wizard, `/agents/[slug]` editor (form ↔ raw-JSON two-way, 1200 ms debounced autosave, conflict banner + reload, 422 issue list, read-only when not editable), `/preview/[token]` public preview page ("draft, not published" banner; https-only links).
- **OpenAPI**: planned `/listings` paths replaced with the implemented `/agents` + `/preview` routes (51 paths total, YAML revalidated). Deviations recorded in-spec: slug addressing (catalog's stable identity) instead of planned `listingId`; global slug uniqueness retained (existing constraint) with publisher slug as the namespace.

## Verified

- `devListings.flow.test.ts` 4/4 (live DB): draft invisible on public `/v1/agents?q=` + detail 404; changed → unchanged → 409 `draft_conflict` → 422 `url_not_https`; preview resolve + TTL 60 → 422 + revoke → 404; cross-org 404; readonly read OK / PUT 403 / mint 403.
- Coordinator live smoke: signup → org → create draft (201, `state:draft`) → public search 0 items + detail 404 → org GET 200 → preview mint/resolve 200 (`preview:true`, manifest name matches) → bogus token 404.
- Developer Portal rebuilt and serving: `/agents`, `/agents/new`, `/preview/[token]` all 200 on :3300.
- Root `pnpm verify` exit 0 (includes catalog regression 47 tests, snapshot gate, all SDK suites).

## Not verified / deferred (honest)

- **Preview == published rendering byte-compare: not done.** Preview renders draft data in the Developer Portal with `@agentstore/ui` primitives; it does not reuse the storefront detail page tree (that component set has not been extracted to `packages/ui` — D0 tranche boundary). The D2 exit criterion on byte-identical screenshots remains open until that extraction; preview data correctness/isolation is proven, visual identity is not claimed.
- Media pipeline: deferred to D3's resumable upload protocol per roadmap (no upload UI shipped in D2).
- Localization: manifest `languages[]` editable; per-locale name/summary/description fields do not exist in the current manifest contract and were not invented.
- Token-scope (API-token) auth on the new routes: session auth now (D1 pattern); scoped-token enforcement lands with D7's CLI surface.
- Fresh-clone migration proof for 0019: applied + down/up on the dev DB; clean-clone re-run is the D13/launch §D step.
