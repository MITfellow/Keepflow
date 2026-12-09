# ADR-0013: Run tenancy partitioning + run-state alias ownership

- **Status:** accepted
- **Date:** 2026-12-09
- **Owner:** coordinator (hostile-review findings F3–F6, SDK Milestone 0 gate)
- **Related:** ADR-0010 (org tenancy), ADR-0008 (`run.source` closed set), `docs/sdk/02-architecture.md` §8, `docs/sdk/04-semantics.md`

## Context

The SDK suite partitioned histories by `run.source`, which left three holes:
pre-org `developer_test` runs (local emulator, no credentials, no org) had
no tenant; invented "platform org"/"reviewer org" tenants existed nowhere
in ADR-0010; and `preview` conflated org-member Listing Preview rendering
(never a run) with D12 preview-channel tester runs. Separately, the
`waiting_approval → waiting_input` rename had circular ownership
(02→04→02) and no transition table.

## Decision

### Tenancy follows the actor, not the purpose label

`run.source` (ADR-0008 closed set) records *purpose*; the history-store
tenant is derived from the *initiating actor's* tenancy:

| Initiator | tenant_kind | tenant_id |
|---|---|---|
| Consumer session (workspace member) | `workspace` | workspace_id |
| Org-member session (publisher portal, Dev Console) | `organization` | organization_id |
| Internal reviewer executing a publisher agent | `organization` | the **agent publisher's** organization_id (actor_user_id recorded separately; internal roles are not org roles per ADR-0010) |
| Local emulator (no credentials, no network) | `local` | emulator-local id persisted in the emulator's local state dir |

- History key: `(tenant_kind, tenant_id, run_id, event_id)`; segment chains
  additionally carry `chain_id` (indexed) for cross-segment console reads.
- `local` histories never leave the machine. Ingestion into platform
  history requires an org-bound re-run under a portal session; emulator
  bundles may be *attached* as artifacts (sanitized), never merged as
  history. This keeps S-119 (zero credential prompts) true without a
  shared NULL bucket or a fake org.
- No synthetic platform/reviewer organizations are invented. Platform-owned
  baseline evals run under the evaluating staff member's context or the
  publisher org being evaluated, recorded via `run.source=eval`.
- Listing Preview (portal D2) mints no run and no tenant. Preview-channel
  (D12) tester runs partition by the tester's tenancy (usually workspace)
  with `run.source=preview`.

### Run states: one owner, one transition table, bounded alias

- `docs/sdk/04-semantics.md` owns the normative run state machine,
  including the full transition table (the prompt §20.1 table, completed
  with guard conditions). `02-architecture` references it; it does not
  restate enums.
- Single wait-kind enum (owned by 04): `approval | input | signal | child | trigger`
  (`timeout` is a race leg, not a parked wait kind).
  State mapping: `waiting_input` ⇔ kind ∈ {approval, input};
  `waiting_signal` ⇔ kind ∈ {signal, child, trigger}.
- Canonical state name is `waiting_input`. `waiting_approval` is a
  read-model alias only (API responses may emit it for legacy clients
  during the transition window). DB storage is canonical from the
  additive enum migration (M2/M3) — existing rows are not rewritten in
  place; they transition out under the table.
- Alias flip-off criteria (owner: 04): alias emission ends at the later of
  (a) 12 months after first authoring-SDK GA and (b) the first ARP major
  bump after GA, provided ≥99% of active clients report `arp/1` conformance
  in telemetry. Until criteria are met the alias stays; removing it early
  requires amending this ADR.

## Consequences

- 02's tenant table and invented orgs are corrected by this ADR; S-007's
  M1 AC is re-scoped to the partition *key and probes* against the stub
  host, with platform RLS proof gated on portal D1 infrastructure
  (which has since landed: migrations 0017/0018).
- Emulator ingestion semantics are now explicit (attach-don't-merge),
  closing a silent data-flow hole.
- Trigger to revisit: D12 preview channels ship with different actor
  shapes, or telemetry shows alias traffic persisting past criteria.
