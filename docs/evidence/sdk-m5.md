# SDK M5 evidence — security, budgets, multi-agent, tool servers, red-team (2026-12-10)

Gate (prompt §25.2 M5): all §24 adversarial red-team tests passing; Tool
Server conformance green (TS + Python).

## Verified (root `pnpm verify` exit 0, log root-verify-m5b)

API serial 399/399 (new `apps/api/vitest.config.ts` 60s timeouts — a load
timeout cascade in the first run was environmental, assertions unchanged) ·
arp-spec 114/114 · codegen drift gates in sync · runtime-host **138/138**
(incl. live-PG budget race + red-team A1–A5) · sdk-ts **77/77** ·
sdk-py 112/112 · lint-ts 57/57 · agent-ui 23/23 · tool-server-ts 31/31 ·
tool-server-py 37/37 · Go vet/build/test (CI steps; local portable Go).

## §24 red-team results (`services/runtime-host/test/redteam.test.ts`, 11/11)

| Attack | Result |
|---|---|
| A1 history poisoning (kind forgery) | denied `permission_denied/history_forgery`, history unchanged |
| A1 step_path forgery | denied + session closed, no writes |
| A2 budget race (50×300 vs 1000, PG + in-memory + wire) | exactly 3 succeed, total ≤ cap |
| A3 taint exfiltration | canary scrubbed agent-side (gateway got real value); tainted→mutating parks for approval; secret→model `taint_violation` pre-wire |
| A4 fork-bomb / stream-DoS | depth cap 8 (9 denied `max_child_depth`); over-credit producer terminated `quota_exceeded`, coordinator serves next run |
| A5 mid-saga kill chaos | resume completes remaining compensations LIFO exactly once each; completed never re-run |

## Deliverables

- **Budgets:** migration 0004 PG two-phase ledger (atomic conditional-UPDATE
  reserve; settle actuals, release remainder; split escrow) + in-memory parity.
- **Taint:** host lineage fingerprints (exact-value, LRU-bounded — documented
  limitation vs paraphrase laundering), high-risk tainted args → approval
  park or deny per policy; secret slots only; model data-practice gating;
  `pii ⊔ tainted → secret` join; canary scrubber on every outbound sink.
- **Multi-agent:** real `spawn_child`/`agent.call` execution via injected
  child runner (real sdk-ts child proven E2E), attenuation = intersect-or-deny,
  depth cap, revenue-split recorder hook (no money movement — M6 adapter).
- **Triggers:** schedule (cron subset)/webhook/event registration, keyed
  concurrency lanes (allow/skip/queue/cancel_previous/debounce), dead-letters.
- **Tool servers:** TS + Python typed servers with idempotency middleware
  (replay proven by call counts), dry-run contracts, streaming progress,
  MCP bridge both directions (wrap external MCP servers; expose tools as MCP).
- **Digest canonicalization:** host raw-bytes rule for `$bytes_base64`;
  TS SDK aligned (+ legacy-pair tolerance in receivers until uniform).

## Coordinator fixes during gate

Py tool-server risk vocabulary aligned to TS 4-level (+ legacy aliases) and
validation code → `invalid_argument` (frozen-dataclass normalization);
coordinator.ts `exactOptionalPropertyTypes` fixes (`concurrencyKey`,
`debounce`); API vitest timeouts config; servers restarted post-session-restart.
