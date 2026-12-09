# AgentStore Developer Portal — planning documents

Written 2026-12-09 via parallel authoring (8 subagents), hostile-reviewed
(3 reviewers: cross-doc consistency, platform-facts accuracy, brief
completeness — 64 conflicts, false-claim and coverage findings), then
reconciled to canonical decisions in ADR-0008/0009/0010. Companion inputs
were absent from `docs/inputs/`; the in-repo platform record was adopted
per ADR-0007.

## Index (brief section → document)

| Brief | Document | Contents |
|---|---|---|
| §4 product definition | [00-vision.md](00-vision.md) | Personas, jobs, principles, scope, success measures |
| §§5–18 requirements | [01-requirements.md](01-requirements.md) | P-001…P-217, testable, traced |
| §5 architecture | [02-architecture.md](02-architecture.md) | C4, integration map, outbox/OLAP/org-tenancy decisions |
| §7.1–7.3 domain | [03-data-model.md](03-data-model.md) | Entities, constraints, RLS plan, invariants I1–I8 |
| §7.4 | [04-dev-api.md](04-dev-api.md) + [openapi-dev-v1.yaml](openapi-dev-v1.yaml) | /dev/v1 conventions; 48 paths, validated YAML |
| §§5.4, 12 | [05-release-pipeline.md](05-release-pipeline.md) | 18-state machine, 34-transition table, tiers, rollout |
| §12.2/§12.4 | [06-review-policy.md](06-review-policy.md) | Draft guidelines G-1.1…G-8.6, tiers, strikes, appeals |
| §§5.5, 14 | [07-metrics.md](07-metrics.md) | Metric dictionary, event taxonomy, k-anonymity, freshness |
| §§5.6, 13 | [08-finance.md](08-finance.md) | Accounts (ADR-0009), postings, statements, payouts, reconciliation |
| §18 | [09-threat-model.md](09-threat-model.md) | STRIDE per component, abuse cases, verification map |
| §19 | [10-test-strategy.md](10-test-strategy.md) | Layers, properties P1–P15 (tests), scenarios G1–G14, budgets |
| §§6, 8–16 UX | [11-ux.md](11-ux.md) | Shell, density, DataTable, forms/drafts, screen inventory |
| §20 | [12-roadmap.md](12-roadmap.md) | D0–D13 vertical slices, checkpoints CP1–CP4, dependency map |

Canonical vocabulary (states, `run.source`, token scopes, paths, roles)
is fixed by ADR-0008; ledger signs/accounts by ADR-0009; org tenancy by
ADR-0010. Where drafts disagreed, the brief won and the losing text was
rewritten — grep for the retired variants (`checks_running`, `/v1/portal`,
`apps/portal`, `tests:run`, `dedupe_key`, platform-funded trials) should
return only mapping/negation mentions.

## Known limitations (consolidated register)

- **Legal:** Publisher Agreement, monetization/tax addenda and Store
  Guidelines are drafts requiring professional legal review; no compliance
  is claimed anywhere (06, 08, 01 P-016).
- **Money:** payments, KYB and tax run through adapters in **test mode
  only**; live mode (providers, banking, tax arrangements) is an operator
  task outside this project. Fee/reserve/threshold values are labelled
  placeholders in versioned config, not commercial decisions (08 §9).
- **Sandbox strength is host-dependent** (WSL2 per ADR-0004, not
  gVisor/Firecracker-grade); the Windows host remains in the trust base (09 R1).
- **No independent security audit yet** — reviews are self-conducted plus
  subagent hostile reviews; this blocks real-data/real-money claims (09 R2).
- **SCIM is not built** (JIT provisioning + manual deprovisioning only);
  listed as a gap, not silently dropped (01 P-008).
- **Real-device / real-screen-reader testing cannot run in CI**; SR
  walkthrough notes are documented evidence substitutes (10 §11).
- **Companion originals absent** — docs derive from the in-repo record
  (ADR-0007); re-diff when originals are supplied.
- **Promos/offers are out of the v1 money path** until a discount-funding
  posting template exists (08 §10.3); **LLM judge is advisory-only** and
  never gates or publishes scores until its calibration gate passes (05/09).

## Evidence

Milestone evidence lands in `docs/portal/evidence/<milestone>/` per
10-test-strategy §14. Checkpoint 1 (these planning docs) is this set.
