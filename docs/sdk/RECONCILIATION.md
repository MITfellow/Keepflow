# SDK Checkpoint 1 — hostile-review reconciliation record

**Date:** 2026-12-09 · **Gate:** SDK Milestone 0 → Checkpoint 1 (prompt §25.2)
**Reviewers:** 3 read-only hostile reviews (protocol/semantics;
API/security/cookbook; architecture/compat/vision). All returned
**NO-GO for a binding freeze** until the blockers below were resolved in
text or waived by ADR. This file is the finding-by-finding index;
normative resolutions live in each document's reconciliation section
(wins on conflict) and in ADRs 0012–0015.

## Verdict after reconciliation

**Proceed to M1 with entry gates.** Blockers resolved in text (below).
M1 may not freeze `arp/1` names/schemas until its own entry-gate ADRs land:
**ADR-0016** (canonical encoding + PRNG/UUID algorithms + test vectors) and
the **remote-profile ADR** (transport routing, token lifecycle). Go/Python
conformance cells report `not_run` until toolchains exist in CI (M2).

## Resolutions by theme

### Naming & tenancy & states (arch review F1–F6)
- ADR-0012: authoring SDKs keep `packages/sdk-ts|sdk-py`; portal clients →
  `packages/portal-client-ts|py` (published names preserved); CLI verbs arbitrated.
- ADR-0013: tenant follows initiator (workspace/organization/local);
  no invented orgs; `waiting_input` canonical, alias criteria in 04 §15.1/15.2.
- 02 §8 tenant table replaced; §13 sequence + signing custody; Q5/Q8 closed.

### Protocol core (protocol review F1–F5, F8–F11, F20–F30)
- 03 §6.14 R-1…R-20: host-appends history (+restricted `history.append`),
  pending-wire/blocking-SDK waits + race groups, catalog 72→78
  (`wait.cancel`, `child.cancel`, `saga.register`, `patch.marker`,
  `wait.cancelled`, `history.warning`), idempotency scope/derivation/lifecycle,
  string `step_path`, `chain_id` lineage, cancel/shield timeline,
  direction enforcement, subcode convention, bundle digest in `run_context`,
  reservation binding, heartbeat split, traceparent ruling, limits authority.
- 04 §15: full 16-state transition table, wait-kind enum + derivation,
  completed carry table, checkpoint-equivalence narrowing, saga terminal
  mapping, clock anchor pin.
- GT canonical numbering = 03 GT-1…GT-10 + GT-11…GT-16 (03 R-20);
  07 §14 maps its superseded GT-01…10.

### API/security coherence (API review blockers)
- ADR-0014 secrets (handles, no `.present`, slot-only `$secret_ref`).
- ADR-0015 approval hash-binding + host-authoritative taint provenance;
  interceptors cannot mutate; model-context gating by declared practice.
- 05 Appendix C vocabulary freeze (entry shape, tiers↔contracts, error
  mapping via subcodes, exact-pin `callAgent`, `amountMinor`+currency,
  query snapshot-only model, `history.usage` P-61).
- 06 §14: invented helpers withdrawn, canary superset sinks, T-21…T-27,
  red-team list merged to 07 A1–A5.
- 09 banner: pseudocode status, §2 superseded by 05 inventory, temperature
  withdrawn, exact-pin wins, harness sketches superseded, host-blocked
  trigger/lane features labelled.

### Requirements, sequencing, toolchains (arch F9–F22; protocol F15–F19/F33)
- 01: suite-tag map to 07 landed; S-003/017/018/020/023/027/029/034/043/045/
  061/066 amended; reschedules S-051→M3, S-090→M6, S-112/115→M3, S-139→M5,
  S-100→M5, S-134–137→M2 (per-release, M7 re-proof); S-144…S-149 patterns +
  S-150 flagship gate added (150 total); counts recomputed.
- 02 §13 combined SDK-M ↔ portal-D sequence; S-006/S-007 stub-vs-platform
  proof labelling.
- 08 amendments: Python 3.11 pin + pydantic lockfile (M1), pyright gate /
  mypy advisory, Go 1.22 + CI setup-go at M2 (`not_run` until present),
  D-3 security exception, D-4 clock owner + mechanical-rename exemption.
- TRACEABILITY.md: S-rollup rows added (all `planned`).

## Explicitly deferred (owned, not forgotten)

| Item | Owner | Gate |
|---|---|---|
| Canonical encoding + PRNG/UUID (ADR-0016) | M1 | blocks `arp/1` freeze |
| Remote transport routing + token lifecycle ADR | M1 | blocks remote capability in freeze; GT-14 at M2 |
| Full param/result schemas (model messages, trigger grammar, approval expiry, dry-run flagging) | M1 arp-spec | M1 exit |
| Fuzz tooling choice (coverage-guided harness, Py property lib) | M1 ADR (07 OPEN-8) | M1 |
| Sanitizer certification (taint downgrade operators) | future ADR (06 §12.1) | patterns claim no downgrade until then |
| Numeric defaults (frame/credit/backoff/retention caps) | 03/04 OPEN registers | M1/M3 as assigned |
| 09 skeleton rewrite to frozen vocabulary | M2 | before any pattern code |
| EX-* example compile pass | M2 | examples are fragments until then |
