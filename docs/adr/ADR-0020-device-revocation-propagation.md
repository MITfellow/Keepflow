# ADR-0020: Revocation / kill-switch propagation to devices — polling + TTL fail-closed (v1), signed bundles later

- **Status:** proposed (build after CP2 checkpoint)
- **Date:** 2026-12-11
- **Owner:** coordinator
- **Related:** ADR-0019 (threads/store), ADR-0018; P2 changes C-5/C-7; matrix gaps #6 (kill-switch local) and cluster 8 (devices)

## Context

Verified today: the cloud kernel denies every agent action when the workspace kill switch is on (`apps/api/src/kernel/policy.ts:117-121`, code `kill_switch_active`; toggle via kernel routes `setKillSwitch`). The matrix audit proved the local side checks nothing: Local Core pairs and proxies catalog reads for a killed workspace, and the harness boots runs regardless. P2 C-7 requires kill-switch/revocation to reach devices (push + polling fallback + signed revocation list with TTL for offline). C-5 adds signed policy bundles with TTL and fail-safe restrictive mode on expiry.

Constraints: no device registry yet (C-2), no push channel, no platform signing-key ceremony for policy bundles yet (P2 §11.9 key management is its own milestone). Local Core currently holds one portal bearer token and calls the cloud with it — the device credential available today.

## Decision (v1, this slice)

1. **Device policy read endpoint (cloud):** `GET /v1/devices/policy` authenticated by the same bearer token the Local Core already holds. Response (single workspace = token's workspace): `{killSwitchEnabled, suspendedAgentSlugs[], revokedVersions[{slug,version}], fetchedAt, ttlSeconds}`. No new tables — derived from existing workspace kill-switch state + agent suspension + version revocation state. (If a field has no existing source, omit it rather than invent state; kill-switch is mandatory, the rest join when their sources exist.)
2. **Local Core enforcement:** fetch policy on startup, on `/v1/pair`, and before each `/v1/agents` proxy; cache last-good with `expiresAt = fetchedAt + ttlSeconds` (default TTL 300s, server-provided). Behavior:
   - `killSwitchEnabled` → `POST /v1/pair` rejected 403 `{code:"kill_switch_active"}`; `/v1/agents` proxy 403 same code; `/v1/status` gains `policy: {state:"kill_switch"|"ok"|"expired"|"unknown", fetchedAt, expiresAt}` (additive, contract v1 compatible).
   - Expired cache (no successful fetch within TTL) → fail closed for pairing/proxy: 503 `{code:"policy_expired"}` with plain-language message; reads of `/v1/health`/`/v1/status` still work (status shows the honest state).
   - Fetch network error with valid cache → serve from cache (state shown with age).
3. **Harness/CLI:** `local status` displays policy state when present; REPL boot prints a notice on `kill_switch`/`expired` (display only in this slice — enforcement lives in the core, which is the single chokepoint; the embedded harness engine gets the same check when hostd extraction lands, recorded as known gap).
4. **Deferred (recorded):** signed bundles + JWS verification, push channel, per-device keys/revocation (C-2), offline grace policy beyond TTL fail-closed. Key ceremony is P2 §11.9 — do not half-build signing here.

## Consequences

- A killed workspace stops pairing/proxying from the device within one fetch (≤ TTL), closing matrix gap #6's verified hole with the credential that exists today.
- Fail-closed expiry can annoy legit offline use beyond TTL — accepted, stated in UI copy ("reconnect to continue"); TTL is server-set so ops can tune.
- Reversibility: additive endpoint + additive status field; removing enforcement = revert one guard.

## How to revisit

Supersede when C-2 device registry + signed bundles land (v2: verify signature, per-device revocation, push). Kill-switch bound ("stopped within X") gets measured in the C-7 scenario test at that point.

## Addendum 2026-12-11 (coordinator-accepted implementation semantics)

Built as: policy fetch *throws* (cloud unreachable/timeout) with no fresh cache → pair stores offline / agents proxy surfaces its own 502 (no cloud data flows while unreachable, so nothing leaks past a kill switch); cloud *answers* non-200 or malformed → fail-closed 503 `policy_expired`; fresh cache → cached state enforced. Rationale: strictly-fail-closed-on-unreachable would break legitimate offline pairing and duplicate the proxy's natural 502; the gate re-engages on first successful contact. Pinned by local-core tests (pair-time 401→503, ttl=0 second-call 503, fresh-cache passthrough). Endpoint fields shipped: `{workspaceId, killSwitchEnabled, fetchedAt, ttlSeconds:300}` — `suspendedAgentSlugs`/`revokedVersions` omitted: no workspace-scoped source exists (`agents.suspended` is platform-global with no workspace column; version state has no revoked value). Recorded as known gap, not faked.
