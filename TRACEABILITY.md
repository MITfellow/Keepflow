# TRACEABILITY — requirement → code → test → evidence

Source requirements: `docs/01-requirements.md` (R-001…R-214). This file is updated in the **same commit** as the code and test that close a requirement. A requirement with no row here is not done.

## How to use

1. When code for an R-xxx lands, add/update its row: implementation path, test path(s), evidence path (`docs/evidence/<milestone>/…`), and status.
2. Status values: `planned` → `implemented` → `verified` (test + observed in the running system) → `deferred` (with reason + ADR).
3. Milestone gate review diffs this file against the milestone's requirement range; missing rows block the gate (process rule; evidence requirement R-210).

## Rows

| Req | Implementation | Test | Evidence | Status |
|---|---|---|---|---|
| R-001…R-214 | — | — | — | planned (pre-M0) |

## Coverage summary

| Range | Domain | Verified count |
|---|---|---|
| R-001–R-018 | Platform/identity/tenancy | 0 |
| R-019–R-036 | Catalog/packages | 0 |
| R-037–R-064 | Storefront/workspace UI | 0 |
| R-065–R-074 | Search | 0 |
| R-075–R-090 | Permission kernel | 0 |
| R-091–R-112 | Runtime/runs/sandbox | 0 |
| R-113–R-126 | Tools/vault/egress | 0 |
| R-127–R-146 | Billing | 0 |
| R-147–R-162 | Reviews/evals/charts | 0 |
| R-163–R-172 | Teams | 0 |
| R-173–R-188 | Workspace/privacy/notifications | 0 |
| R-189–R-200 | Design/a11y/i18n | 0 |
| R-201–R-214 | Testing/evidence/ops | 0 |
