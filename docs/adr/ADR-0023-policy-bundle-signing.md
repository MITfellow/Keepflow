# ADR-0023: Signed device policy bundles — Ed25519 envelopes, key hierarchy, core verification (v2 of ADR-0020)

- **Status:** proposed · **Date:** 2026-12-12 · **Owner:** coordinator
- **Related:** ADR-0020 (unsigned v1 polling, TTL fail-closed, addendum semantics), ADR-0021 (local permission taxonomy, C-4), P2 C-5/C-7

## Context

ADR-0020 shipped unsigned polling: cloud `GET /v1/devices/policy` returns `{workspaceId, killSwitchEnabled, fetchedAt, ttlSeconds:300}` plus optional `deviceStatus` (`apps/api/src/routes/devicePolicy.ts:43,172-178`); Local Core trusts any 200 with a boolean `killSwitchEnabled` and caches it (`services/local-core/src/server.ts:303-306,318-324`). That holds only while transport and endpoint are honest — a MITM, hostile/stale mirror, or replayed old "kill switch off" response defeats it. ADR-0020 deferred signed bundles explicitly (`docs/adr/ADR-0020-device-revocation-propagation.md:22,32`).

P2 §11.9 key-management expectations (offline root / online intermediate / rotation / compromise) were supplied in chat only; `docs/inputs` is absent in-repo, so ADR-0020 is the in-repo record (`ADR-0020:12,22` names §11.9 its own milestone). Claims about §11.9 below are **Inferred** from that record plus this proposal, not quotations. **Unknown:** whether §11.9 mandates any specific endpoint, TTL, or ceremony format beyond the hierarchy shape.

Verified current sources this ADR builds on:

- Kill-switch truth is one column: `decide()` denies first on `killSwitchEnabled` (`apps/api/src/kernel/policy.ts:117-123`); `evaluateForWorkspace` reads `workspaces.killSwitchEnabled` (`apps/api/src/kernel/service.ts:129,158-159`); `getWorkspacePolicyState` reads the same column for devices (`apps/api/src/kernel/policy.ts:235-246`).
- `suspendedAgentSlugs`/`revokedVersions` have **no workspace-scoped source today** and were omitted, not faked (`apps/api/src/routes/devicePolicy.ts:30-40`; ADR-0020 addendum :36). The schema reserves them; the signer must not populate them until a real source exists (omit field → treated as `[]`).
- `deviceStatus` is per-device, header-driven (`x-agentstore-device-id`), `"active"|"revoked"|"unknown"`, omitted without the header (`apps/api/src/routes/devicePolicy.ts:53-57,150-171`); core gates on it distinctly (`server.ts:253,325`).
- Core gate semantics to preserve: cloud-answer failures → `expired` fail-closed; network failure with fresh cache → cached state; no HTTP response and no cache → `unreachable` fall-through (`server.ts:245,285-306`; ADR-0020 addendum :36).
- Existing Ed25519 manifest signing: `signManifest`/`verifyManifest` over `canonicalJson`, SPKI/PKCS8 PEM, `{keyId, alg:"ed25519", sig}` (`apps/api/src/catalog/signing.ts:15-27,33-61`); canonical JSON sorts keys, drops `undefined`, rejects non-finite numbers (`apps/api/src/catalog/canonical.ts:8-29`). Manifest keys come from env only, never the package (`signing.ts:12-14`; `SIGNING_KEYS_JSON` map `apps/api/src/cli/admin.ts:30,40-48`) — but that verifier takes a trusted PEM directly and checks nothing about kid, window, or revocation (`signing.ts:43-47`). Bundle verification must add all three (divergence below).
- Core policy cache today is **memory-only, never persisted** (`services/local-core/src/store.ts:24-28,76,109-116`). Signed bundles change this: rollback/revocation state must survive restart (see Verification).

## Decision

### 1. Bundle schema v1 (signed payload, canonical JSON)

```text
bundle = {
  v: 1,                          // schema version; unknown v -> reject (fail-closed, not best-effort)
  workspaceId: string,           // token's workspace; core must match its paired-workspace expectation
  issuedAt: string,              // RFC3339 UTC, signer clock
  expiresAt: string,             // RFC3339 UTC; expiresAt-issuedAt <= 7d hard cap, else reject even if signed
  kid: string,                   // signing intermediate id (also envelope kid; mismatch -> reject)
  killSwitchEnabled: boolean,    // mandatory; the only field with a source today
  suspendedAgentSlugs?: string[],          // omit until workspace-scoped source exists; omitted == []
  revokedVersions?: [{slug, version}],     // omit until a revoked version state exists; omitted == []
}
```

- **Scope: per-workspace bundle. `deviceStatusByFingerprint` is NOT in the bundle.** One signed workspace object serves every paired device and is cacheable/replayable offline; a fingerprint→status map would disclose the device roster to any workspace device and force re-signing on every enrollment change. `deviceStatus` stays in the authenticated response channel, outside the bundle (`devicePolicy.ts:150-171` shape preserved). Honest limit: that one field remains TLS/auth-protected but not signature-protected — same trust as ADR-0020 v1 for it, recorded not hidden. A future per-device signed bundle (C-2 device keys) supersedes by new `v`, not by adding the map to v1.
- **`grantsCeiling`: omitted in v1, not reserved.** ADR-0021 freezes C-4 vocabulary but states no enforcement lands with it (`docs/adr/ADR-0021-local-permission-taxonomy.md:10`); no ceiling source exists to sign today. Reserving invites a speculative shape; `v` exists so v2 adds it with its own ADR, tests, and plain-language copy.
- Lists, when they appear, are sorted+deduped by the signer before signing (canonical JSON does not sort arrays, `canonical.ts:17-19`); verifier treats order as signed bytes, no re-normalization beyond shape validation.

### 2. Signing and key hierarchy

- **Algorithm:** Ed25519, `node:crypto` `sign(null,…)`/`verify(null,…)` over `canonicalJson(bundle)` — reuse `apps/api/src/catalog/signing.ts:33-61` mechanics and `{alg,sig}` convention; add a bundle signer/verifier beside it rather than overloading `signManifest` (different lifecycle checks).
- **Envelope:** `GET /v1/devices/policy` 200 becomes `{bundle, kid, alg:"ed25519", sig(base64), killSwitchEnabled, fetchedAt, ttlSeconds, deviceStatus?}`. Top-level legacy fields mirror the bundle for old cores during migration only. **Rule: if `bundle` is present, new core derives state from the verified bundle only; an invalid envelope must never fall back to unsigned mirrors** (that fallback is the downgrade attack). Unsigned `deviceStatus` (§1) is the sole exception.
- **Hierarchy:** offline **root** (signs intermediate public-key entries; never on a server, in repo, or DB) → online **intermediate** (bundle-signing key, `kid`) → per-bundle `kid`. Shape **Inferred** from ADR-0020's §11.9 reference (chat-only brief); concrete formats below are this proposal.
- **Server custody:** intermediate private key lives ONLY in a secret-manager/env slot injected at deploy (e.g. `POLICY_BUNDLE_SIGNING_KEY_PEM` + `POLICY_BUNDLE_SIGNING_KID`), extending env-only pattern `signing.ts:12-14`. Never repo/DB plaintext, never logged. DB may store public keys + kid metadata + revoked flags (non-secret). Missing/invalid signing slot fails policy issuance loudly at startup (503), never silently emits unsigned bundles.
- **Public surface:** `GET /v1/devices/policy-keys` → `{keys:[{kid, publicKeyPem(spki PEM), notBefore, notAfter, revoked, rootSig}]}` where `rootSig` is root Ed25519 over `canonicalJson({kid, publicKeyPem, notBefore, notAfter, revoked})`. Revoked kids stay as tombstones (`revoked:true`) — deleting the row makes revocation unlearnable. Core pins the **root public key in its config** (built-in default, overridable only via first-pair config file); trusts an intermediate only after verifying `rootSig`. Honest trust root: pinned root + TLS to configured `cloudBaseUrl`. **TOFU fallback (weaker, explicit only):** pin root fingerprint on first fetch over TLS still trusts that fetch fully — log `policy_trust_tofu`, surface in `/v1/status`, never silently downgrade pinned→TOFU. (**Unknown:** whether shipped cores can carry a pre-pinned root; resolve at build time.)
- **Rotation:** publish new intermediate (`notBefore`=cutover) while old stays valid; signer switches at `notBefore`; overlap ≥ max bundle TTL (7d cap) + clock skew. Core accepts bundle under kid K iff K known, not revoked, `rootSig` valid, and bundle `issuedAt ∈ [K.notBefore, K.notAfter]` (issuance-time window, so pre-rotation bundles stay valid until their own `expiresAt`).
- **Compromise:** root-signed revocation sets `revoked:true` (+ fresh intermediate issued). Core learning a cached bundle's kid is revoked **rejects it even if unexpired**, drops it as last-good, fails closed (`expired` semantics) until a valid bundle under a non-revoked kid arrives. Persisted denylist: `revokedKids[]` + verified-key cache + last-accepted bundle on disk in core data dir (0600, atomic temp+rename per `store.ts:2-9` pattern) — memory-only cache (`store.ts:24-28`) would forget revocation on restart.

### 3. Core verification flow (insert in `fetchDevicePolicyState`, before cache write)

Today any 200+boolean passes (`server.ts:299-306`) and writes cache (`server.ts:317-324`). New flow after parse:

1. No `bundle` field → legacy unsigned path **only during migration window** (§4); local log `policy_unsigned_accepted`; `policy.signed=false` in status.
2. Shape-validate bundle (closed `v:1` schema, types, list caps); require `bundle.kid === envelope.kid`, `alg==="ed25519"`.
3. Kid allowlist: kid in cached keys (fetch `policy-keys` if unknown/stale), `rootSig` verified, not revoked, issuance window holds (§2). Unknown/revoked kid → reject, keep last-good.
4. Verify `sig` over `canonicalJson(bundle)` with that kid's public key (reject-on-throw like `signing.ts:48-60`).
5. Time vs core clock: `issuedAt ≤ now+300s` skew allowance; `expiresAt > now−300s` (no grace beyond skew); `expiresAt−issuedAt ≤ 7d` hard cap. Backwards clock is bounded by monotonicity (step 6) + cap.
6. Replay/rollback: persist `lastAcceptedIssuedAt`+hash per (`cloudBaseUrl` origin, `workspaceId`). Reject `issuedAt < lastAccepted`; equal accepted only if hash identical (idempotent refetch); newer replaces.
7. Workspace match: `bundle.workspaceId` must equal the workspace the token resolves to (learned from authenticated response `workspaceId`, `devicePolicy.ts:172-178`); mismatch → reject (cross-workspace replay useless).
8. **Atomic replace only on full success:** persist {bundle, kid, fetchedAtMs, expiresAtMs=bundle.expiresAt, lastAcceptedIssuedAt, hash, keys, revokedKids}, then update in-memory gate. Any failure: keep last-good until its `expiresAt`, then ADR-0020 mapping (answered+unusable → `expired` 503; network error → cached/`unreachable`). Gate codes unchanged (`server.ts:245`).

### 4. Migration from ADR-0020 v1 unsigned polling

Cloud dual-emits (§2 envelope + legacy mirrors) from slice day one; core dual-accepts: unsigned v1 accepted with warning log + `signed:false`, signed preferred whenever present. **Unsigned removal deadline: 90 days after first signed-capable core release** (owner confirms, Q5); after removal, unsigned/absent-envelope 200 → `expired` fail-closed (cloud answered; no `unreachable` fall-through). Telemetry v1 **local only**: structured log `{event:"policy_bundle_verify_failed", reason}` with reason ∈ `{bad_signature, unknown_kid, revoked_kid, expired, wrong_workspace, rollback, bad_shape, ttl_over_cap, unsigned_accepted}`; kid/workspaceId allowed, never token/full sig. Additive `/v1/status.policy`: `{signed, kid, lastVerifyError}`. Server-side telemetry upload needs its own approved design (follow-up).

### 5. Test strategy

- **Vector tests (api):** throwaway keypair generated in-test (`generateSigningKeyPair`, `signing.ts:21-27`); never commit private keys/fixed PEM fixtures. Valid bundle verifies; each tamper must reject: bit-flip `killSwitchEnabled`, edited `expiresAt`, wrong workspace, unknown kid, revoked kid, `alg:"hs256"`, envelope/bundle kid mismatch, TTL >7d, unknown `v`.
- **Core unit:** §3 matrix incl. equal-`issuedAt` same-hash accept vs different-hash reject, rotation overlap (old-kid pre-rotation bundle accepted; revoked-kid rejected even unexpired), persisted denylist survives restart (new store over same dir).
- **Core integration vs stub cloud:** stub serves signed-valid/tampered, unsigned-legacy, rotating keys; assert gate mapping unchanged (valid+kill → 403 `kill_switch_active`; tampered+fresh last-good → cached enforced; tampered+expired/none → 503 `policy_expired`; network down → `unreachable` preserved). **Downgrade regression:** tampered envelope + permissive unsigned mirrors must be refused.

## Open decisions for owner

1. **Bundle scope** — Recommend per-workspace bundle; `deviceStatus` stays authenticated-channel (§1). Alternative: per-device signed bundles (stronger `deviceStatus`, per-fetch signing + C-2 coupling; defer to device-key ADR).
2. **Max TTL** — Recommend signer default 300s (today's bound, `devicePolicy.ts:43`), server-issued max 24h, core hard-reject >7d (§3.5) defense-in-depth. Alternative: issue up to 7d (longer offline life, slower kill propagation while offline).
3. **Keys-endpoint auth** — Recommend public unauthenticated (public keys aren't secret; `rootSig` is authenticity; token-revoked device must still learn revocations). Alternative: bearer-required (hides kid metadata, chicken-and-egg above). Either way: no workspace data, rate-limited.
4. **Offline grace beyond expiry, already-running sessions** — Recommend none for new pair/proxy/task creation (fail-closed, ADR-0020); v1 does not retroactively kill running local tasks (gate fires at create-time, `server.ts:748-792`; **Unknown:** safe kill-all hook on `TaskRunner` — check before promising). Alternative: expiry kills running tasks (needs runner support + notice; separate slice).
5. **Unsigned-acceptance deadline** — Recommend 90 days post signed-core release (§4), then fail-closed. Alternative: fixed calendar date.
6. **Root pinning** — Recommend root public key shipped in core config; TOFU logged fallback only (§2). Alternative: TOFU-first default (simpler, weaker first-fetch trust).

## Consequences

- Kill-switch/revocation state becomes tamper-evident and replay-resistant offline within bundle TTL; the ADR-0020 "trust any 200" hole closes without push.
- New operational burden: root ceremony, intermediate custody/rotation, revocation runbook. Lost root / leaked intermediate is a real incident; §2 compromise path is the mitigation and needs a rehearsed owner.
- `suspendedAgentSlugs`/`revokedVersions` stay empty until workspace-scoped sources exist — signing an always-empty list must not be marketed as revocation coverage.
- Reversibility: envelope additive; reverting signed acceptance possible only during dual-accept window. After §4 deadline, reversal needs a core release.

## How to revisit

Supersede by: per-device signed bundles (C-2 device keys), push delivery (C-7), `grantsCeiling` v2 (with ADR-0021 enforcement), or shipped root pins replacing TOFU fallback. TTL/kid-policy changes land as addendum here.
