# ADR-0008: Canonical portal vocabulary (states, run sources, scopes, paths, roles)

- **Status:** accepted
- **Date:** 2026-12-09
- **Owner:** project owner (delegated)
- **Related:** `docs/portal/05-release-pipeline.md`, `07-metrics.md`, `04-dev-api.md`, `openapi-dev-v1.yaml`; hostile reviews H1–H3 (2026-12-09)

## Context

The first portal planning drafts (fan-out authors) produced three incompatible vocabularies for the same concepts: release states (8 vs 16 vs 18 values), `run.source` (4 vs 7 vs 5 values), token scopes (four different lists), API paths (`/dev/v1/orgs/…` vs `/dev/v1/organizations/…` vs `/v1/portal/…`), and role taxonomies (7 vs 5 vs 4 roles). Two documents cannot both be implemented; the contracts package must hold exactly one enum per concept or every client drifts.

## Decision (canonical, brief-grounded)

1. **Release lifecycle:** the 18-state machine in `05-release-pipeline.md` (draft → submitted → validating → scanning → evaluating → in_review → approved|changes_requested|rejected → scheduled → rolling_out → live; side states withdrawn, superseded, rolled_back, suspended, revoked, removed), stored on the existing `agent_versions` row. There is **no parallel `releases` table**; "Release" is the API name for a version row written once by the Release orchestrator. Listing state is derived from the live release/snapshot, never stored independently. Rollback reactivates a superseded release via one explicit guarded transition.
2. **`run.source`:** closed 5-value enum `production | developer_test | preview | eval | reviewer`. Consumer trial dry-runs are `production` with a trial flag (excluded from public denominators, funnel entry). `publisher_live_test` is `developer_test` + live-test flag, not a source.
3. **Token scopes (closed):** `agents:read, agents:write, releases:submit, analytics:read, finance:read, support:write, webhooks:manage, audit:read` (brief §16.2) plus `runs:execute` (portal addition for Studio/CLI test runs, recorded here). Human tokens default 90-day expiry, max 365 days; OIDC exchange ≤10 minutes. Creation requires Admin+; `finance:read` creation requires Owner + step-up; scope ⊆ grantor.
4. **API paths:** `/dev/v1/organizations/{orgId}/…` everywhere, releases nested `…/listings/{listingId}/releases/{releaseId}/…` including SSE `events`. Review decisions go through `/dev/v1` with internal reviewer auth, never the consumer `/v1` + an admin flag.
5. **Roles:** publisher org roles `owner, admin, developer, analyst, support, billing, readonly`; internal Review Console roles `reviewer, senior_reviewer, trust_safety_admin, editor` (editor = D12 editorial console only, no publish rights — the brief's "three internal roles plus lightweight editor").
6. **Verification:** 6-state `unverified|pending|verified|rejected|revoked|suspended`; organization `status` is only `active|closed`.
7. **Hashes:** `archive_sha256` (identity/idempotency) and `manifest_canonical_hash` (signing/snapshot) are the only hash names; bare `content_hash` is banned.
8. **Package ceiling:** release packages ≤50 MiB compressed / 200 MiB uncompressed (platform spec); the resumable upload endpoint accepts ≤512 MiB with per-kind caps enforced at validation.

## Consequences

- Positive: one enum per concept in `packages/contracts`; portal, CLI, backend and Review Console cannot drift apart; cross-doc conflicts from the hostile review are closed by construction.
- Negative: drafts written before this ADR needed reconciliation edits across `docs/portal/` (done 2026-12-09); the OpenAPI file was regenerated to match.
- Reversibility: medium — vocabulary changes after code exists require contract versioning + migration; hence the rigidity now.
- Trigger to revisit: a brief amendment superseding §5.4/§5.5/§7.4/§16.2, via a superseding ADR.
