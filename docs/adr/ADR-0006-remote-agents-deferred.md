# ADR-0006: Remote agent runtime kind deferred

- **Status:** accepted
- **Date:** 2026-12-08
- **Owner:** project owner (brief §5.2 marks kind (c) optional and ADR-justified)
- **Related:** `docs/05-agent-package-spec.md` §3

## Context

The brief defines three runtime kinds: (a) declarative, (b) code agents in a sandbox, (c) remote agents — an HTTPS endpoint with signed callbacks — and requires only that (a) and (b) be "fully real"; (c) is optional with an ADR.

## Options considered

1. **Chosen: defer (c).** Ship (a) and (b) fully real first. Keep `remote` as a reserved manifest enum that fails validation with a specific error (`runtime_kind_deferred`) rather than being silently ignored.
2. Implement (c) now — adds: callback endpoint surface, replay/signature protocol, egress policy for outbound calls, new threat cases (forged callbacks, callback flooding, endpoint SSRF), plus protocol tests — significant security scope before the kernel and runtime have hardened.
3. Drop (c) from the spec entirely — forecloses a known future need; harder to add later without a manifest version bump.

## Decision

Option 1. Rationale: the value of this phase is depth on (a)/(b) with the permission kernel, sandbox and ledger fully real; (c) duplicates none of that but multiplies the attack surface (an internet-reachable, signed-callback channel) that the threat model must then cover. Deferral is reversible via a manifest version bump with its own ADR + threat-model amendment.

## Consequences

- Positive: smaller M5–M7 security scope; every agent kind runs through the same mediated gateway (simpler invariant to test).
- Negative: teams that need remote agents wait; noted in known-limitations at M14.
- Reversibility: high (new manifest version + protocol addition).
- Trigger to revisit: a concrete first-party use case that cannot be expressed as declarative or sandboxed code, or post-M14 publisher-portal work.
