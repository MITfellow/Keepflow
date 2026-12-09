# ADR-0016: Canonical encoding + deterministic PRNG/UUID (M1 entry gate)

- **Status:** accepted
- **Date:** 2026-12-09
- **Owner:** coordinator (03 §6.14 R-15 / 04 §15.7 gate; blocks `arp/1` freeze)
- **Related:** `docs/sdk/03-protocol.md` §6.14, `docs/sdk/04-semantics.md` §3.3–3.4, S-020

## Context

Fingerprint equality (replay determinism), idempotency-key derivation,
history byte accounting, and `ctx.random()`/`ctx.uuid()` all depend on
(a) a canonical JSON encoding identical across TS/Py/Go and (b) a seeded
PRNG whose streams are byte-identical across languages. 04 fixed
properties only (OPEN-O01/O02); 03 deferred both. This ADR pins algorithms
simple enough for stdlib-only implementations in all three languages.
Test vectors are part of the decision (M1 `packages/arp-spec` ships them;
TS and Python implementations must match byte-for-byte in CI).

## Decision

### Canonical encoding: JCS (RFC 8785) subset, no dependencies

Canonical form of a JSON value = RFC 8785 JSON Canonicalization Scheme:
UTF-8, object keys sorted by UTF-16 code units, minimal separators,
numbers per ECMAScript `Number::toString` (shortest round-trip; integers
within ±2^53 exact, `-0` → `0`), strings minimally escaped (only `"` `\`
and control chars `< 0x20` escaped, short escapes where defined).
Scope rules for ARP:
- Duplicate object keys in inbound JSON → `invalid_argument` (parser-strict;
  canonicalization never sees duplicates).
- Numbers outside ±2^53, non-finite, or with exponent form that JCS renders
  in exponent notation are legal JSON but canonicalize deterministically
  per JCS; fingerprint computation uses canonical bytes (no float-equality
  shortcuts anywhere — comparisons are on canonical bytes).
- `undefined`/absent vs `null` are distinct and preserved (absent stays
  absent; explicit `null` stays `null`) — canonicalization does not normalize them.
- Unicode: strings are canonicalized as-is (no NFC normalization);
  producers MUST NOT emit unpaired surrogates (invalid UTF-8 on the wire).

Fingerprint: `sha256(canonical_bytes({type, step_path, target}))` hex.
History byte accounting: sum of canonical byte lengths of event envelopes.
Credit byte-cost: canonical byte length of the chunk payload value
(after spillover decision; spilled payloads charge their artifact bytes).

### PRNG: HMAC-DRBG-lite (counter-mode HMAC-SHA256)

Seed material (bytes): `utf8("arp-prng-v1") || utf8(run_id) || uint64be(seq)`
where `run_id` is the canonical lowercase UUID string (UTF-8 bytes — no
hex-decode ambiguity, by design) and `seq` is the per-run deterministic
random counter (ordinal of `ctx.random`/`ctx.uuid` draws in orchestration
order, starting at 1; uuid draws consume one seq per UUID).
Key stream: `block(i) = HMAC-SHA256(key=seed_material, msg=utf8("block") || uint32be(i))`
for i = 0,1,2… concatenated.
`ctx.random()` → `uint64be(first 8 bytes) / 2^64` (float in [0,1)); the
integer form `ctx.randomInt(n)` → `uint64be(first 8) mod n` (modulo bias
accepted and documented; n ≤ 2^53). Replay re-derives identically because
draw order is orchestration order (04 §7 scheduling).

### UUID: deterministic name-based (UUIDv5-shaped)

`ctx.uuid()` → bytes = `sha256(utf8("arp-uuid-v1") || utf8(run_id) ||
uint64be(ordinal))`; take first 16 bytes, set version nibble `5` and
variant bits `10`, render canonical lowercase UUID string. Stable across
languages by construction (one hash, no SHA-1 dependency).

### Dependency posture (M1)

No new dependencies: TS uses `node:crypto`; Python generated code is
stdlib-only (dataclasses + validators); Go generated code is stdlib-only.
Pydantic/pyright adoption for `sdk-py` is deferred to M2 scaffolding with
its own dependency-approval record. TS validators are generated as Zod
schemas (zod is already a workspace dependency via `@agentstore/contracts`).

## Consequences

- `arp/1` freeze still requires: ADR-0016 test vectors passing in TS +
  Python conformance (Go vectors verified once Go toolchain lands in CI).
- Implementers cannot substitute platform RNGs; lint rules (06) ban them
  in orchestration (already specified).
- Trigger to revisit: a demonstrated cross-language float-rendering
  divergence on the JCS number path (then pin a decimal subset).
