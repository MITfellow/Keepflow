# SDK M6 + M7 + launch hardening — evidence (2026-12-10)

Gate: root `pnpm verify` **exit 0** (`DATABASE_URL=postgres://agentstore:agentstore_dev@127.0.0.1:5432/agentstore`),
log `root-verify-launch.log` this session. Counts from that run:

- web verify (lint/typecheck/build/tests) green; API serial suite green (incl. new `seed.guard.test.ts` 3/3)
- arp-spec, codegen drift gates (`check:ts|py|go`) + **snapshot gate** (`check-snapshot`: sdk-ts/sdk-py in sync)
- runtime-host (incl. live-PG), sdk-ts 97, sdk-py 116, lint-ts 57, agent-ui 25, tool-server-ts 31, tool-server-py 38
- studio-interpreter 82, CLI 49 (incl. upgrade/codemods 19), test-ts 9, test-py 5
- flagships: research-analyst-ts 4, pr-engineer-ts 5, incident-triage-py 6, concierge-py 8

## M6 delivered
- Layer-2 patterns + Layer-3 templates (`packages/sdk-ts/src/patterns.ts`, `templates.ts`)
- Studio IR interpreter (`agents/studio-interpreter`, 82 tests, all 11 node kinds)
- CLI + emulator + Dev Console (`packages/cli`): `agent dev/test/eval/replay-test/inspect/signal/run/doctor/codegen/init`; `agent doctor` smoke verified
- Test harnesses: `@agentstore/test` (9 tests incl. every-event crash resilience) + `agentstore-test` Py (5 tests)

## M7 delivered
- Developer Portal SDK Hub (`apps/developer/src/app/sdk/**`, live :3300): `/sdk`, `/sdk/api` (64 ops / 48 paths from `openapi-dev-v1.yaml`), `/sdk/upgrade` ("No deprecations affect arp/1 yet"), `/sdk/runs` honest empty state
- API freeze: committed snapshots `packages/codegen/etc/sdk-ts.api.md` (957 export decls) + `sdk-py.api.md` (654 entries), drift-gated in `pnpm verify` + CI
- Codemods: `agentstore agent upgrade` (budget-field-rename, tier-alias-canonicalize), idempotent, dry-run supported
- Flagships (built/tested locally, **not published** — Portal D2/D3 boundary documented): research-analyst-ts (mapReduce+reactLoop+citations), pr-engineer-ts (graph+saga+approval), incident-triage-py (taint-labelled webhook agent), concierge-py (supervisor over 3 pins; now uses real Py `call_agent`)

## Launch hardening + security-review fixes (independent review: 0 critical, 4 high, 3 medium, 6 low)
- **H-1** taint lineage: containment matching (either direction) + base64/hex encoded fingerprints recorded at write; regression test (interpolated/base64/chunked evasion parks for approval)
- **H-2** coordinator risk: agent-claimed `params.risk` never trusted; no host tool config → fail-closed high risk
- **H-3** emulator: Host allowlist, same-origin + `application/json` + per-boot token on mutations; Dev Console meta-token; CLI signal fetches token from `/api/health`
- **H-4** storefront: agent-authored `ApprovalCard` unwired from real decide (host card only)
- **M-1** web real-mode: payment-method delete + tools disconnect routed through gated client; fake provider-save removed in real mode; DELETE helpers use cross-origin credentials correctly
- **M-2** artifact taint: `$artifact` refs resolve stored labels into both gates; ref-copies inherit labels; `memory.export` records lineage + spills under joined entry labels; `artifact.get` denies registered-canary content and records lineage
- **M-3** webhook tokens: server-generated only (client tokens ignored), SHA-256 at rest, timing-safe compare, plaintext once in register response
- **L-1/L-2** agent-ui: `isSafeSameOriginPath` rejects whitespace/control/backslash (char-code regex); strict nested schemas, capped arrays/records, schema-gated citation `href`
- **L-3** Python stdio/MCP line caps (1 MiB, TS parity) · **L-4** emulator strips `*KEY/*SECRET/*TOKEN/*PASSWORD/*CREDENTIAL*` env from agent subprocesses · **L-5** `/design/dev` gated out of production builds · **L-6** tool-server idempotency keys include args fingerprint (TS+Py): same key + different args executes

## Launch state
- `docs/LAUNCH.md`: code-complete items vs owner-only Render actions (domains, old `keepflow` service, blueprint commands, cache clear), provider keys, verification steps, rollback. **Flagged gap: blueprint defines no API service** — owner must decide API home + `NEXT_PUBLIC_API_BASE_URL`/`CORS_ORIGIN` before real-mode launch.
- Seed guard: production `db:seed` refuses without `ALLOW_DEMO_SEED=1`; seed writes no credentials. No demo auth in API (sweep verified twice).
- Honest non-goals: test-mode payments, WSL2 sandbox cannot run on Render (launch scope = declarative agents + catalog/storefront), deterministic-fake model without keys, no SMTP sending code.
- Live servers verified: API :8080 `/readyz` 200, web :3100 200 (real mode), developer :3300 `/sdk*` 200, review :3301 200, marketing :3200 200, docs :3201 200.

## Not verified / deferred (honest)
- Remote ARP profile ADR (transport routing/token lifecycle) — remote capability outside `arp/1` freeze; GT-14 deferred.
- pyright absent (mypy --strict is the Py gate); Go `-race` not run (no CGO); Go in CI via setup-go.
- Real-mode S-UI E2E seeding (`E2E_RUN_ID` gate — skips honestly; no signal-send endpoint yet, UI states this).
- Portal D2+ (publish pipeline) not built — flagships cannot publish yet; catalog `composable` remains false until manifests declare it.
- Fresh-clone proof at this commit: `pnpm verify` ran in-place; a clean-clone re-run is the pre-launch step in `docs/LAUNCH.md` §D.
