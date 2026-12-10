# Portal D3 — Releases and pipeline, CP3 (2026-12-10)

Gate: **CP3** — a real signed package travels portal upload → `/dev/v1` → chunked assembly → validator → ZIP scanner → signature verify → orchestrator → stored `submitted` release with outbox events, streamed on the release page timeline. Root `pnpm verify` **exit 0**; live coordinator smoke reproduced the whole path over HTTP.

## Delivered

- **Migration 0020** (+down): `outbox_events`, `upload_sessions`, `upload_parts`, `org_signing_keys`; lax-default RLS on all four (with `NULLIF(...,'')` GUC-cast fix found by test). Applied to dev DB; down/up verified in a rolled-back transaction.
- **Outbox** (`catalog/outbox.ts`): events written in the orchestrator transaction; relay (2 s interval, started in `index.ts` when DB configured) marks `published_at` idempotently; `drainOutbox` guarded per-row so redelivery never double-publishes.
- **Uploads** (`catalog/uploads.ts`): chunked sessions (create → PUT parts → complete), 512 MiB transport cap, ≤50 MiB assembly via existing archive limits, max 5 active sessions/org (429), 24 h expiry, per-part SHA-256, fs-backed parts under `UPLOAD_DIR` (tmp default).
- **Orchestrator** (`catalog/releases.ts`): the only portal write path into catalog tables. Validate → publisher match → signature verify against org-registered Ed25519 keys (publisher-held private keys; platform stores public keys only — ADR-0008/erratum honored) → atomic store (agent upsert, version insert or draft→submitted transition, ZIP text files on fresh store only) + 4 outbox events (`release.validated/scanned/signed/stored`) + audit in one transaction. Duplicate (agent, version, hash) → 200 unchanged, no new events; different hash → 409; validation failure writes no version.
- **Signing keys API**: register (owner/admin; Ed25519 PEM validated; `keyId = sha256(PEM)[:16]`), list, revoke.
- **SSE**: `GET .../releases/:releaseId/events` — replay from `Last-Event-ID`, 500 ms poll, 15 s heartbeat, closes after `release.stored` drained; 404 problem+json before hijack for unknown/cross-org releases.
- **Frontend** (`apps/developer` `/releases`): signing-key management (public keys only, explicit private-key-never-uploaded note), chunked ZIP upload with progress + resume-from-missing-parts, envelope completion with honest signing instructions (signature produced by publisher tooling; D7 CLI), releases list, live `StatusTimeline` over SSE.
- **Spec**: planned top-level `/uploads` + listings-nested release paths replaced with implemented org-scoped routes; remaining planned children (checks/submit/rollout/tests/evals) re-rooted under `/organizations/{orgId}/releases/{releaseId}`. 51 paths, YAML valid, no duplicates.

## Verified

- `devReleases.flow.test.ts` 6/6 (live DB): key register/fingerprint, 2-part signed ZIP → 201 `submitted`, exactly 4 outbox events, drain idempotent (`published_at` unchanged on second drain), resubmit 200 unchanged (still 4 events), tamper → 422 `signature_invalid` + no version written, traversal ZIP → 422 `archive_path_invalid`, cross-org complete → 404, readonly upload → 403, SSE contains `release.stored`.
- Catalog regression 51/51 (service/pure/archive/devListings).
- Coordinator live smoke (fresh signed ZIP over HTTP): signup → org → key → draft → 1-part upload → complete 201 `stored` → resubmit 200 unchanged → SSE replay shows `validated, scanned, signed, stored` in order.
- Root `pnpm verify` exit 0.

## Known limits (honest)

- Orphaned upload sessions (never completed) expire after 24 h but no sweeper deletes their part files yet; completed uploads delete files immediately.
- Relay stop-on-close hook not individually verified (timer is `unref`'d; inferred clean shutdown).
- SSE verified via real HTTP fetch (smoke) + inject (tests); browser EventSource path exercised only by build/unit reading — first interactive browser pass is D13's job.
- Managed-KMS signing remains an interface seam: only publisher-held keys verify today; no platform-custodied signing (by erratum design).
- Releases stop at `submitted` — review/publish transitions are D6 (CP4).
