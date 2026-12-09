# AgentStore final audit report (M14 release candidate)

Date: 2026-12-09. HEAD at audit: `2960671` + M14 test-budget fixes.
Scope: full program M0–M14 per `docs/09-roadmap.md` and the master
build brief. This report indexes evidence; it does not replace the
linked artifacts.

## Evidence index

| Artifact | What it proves |
|---|---|
| `docs/evidence/m14-fresh-clone.json` | Fresh clone from GitHub: install 79s, migrate+seed on a new DB, full `pnpm verify` green in 209s |
| `docs/evidence/m4-search-eval.json` | Search quality on 237 labeled queries (remeasured 2026-12-09): recall@10 0.938, NDCG@10 0.824, mean 19.95ms, p95 31.30ms |
| `docs/evidence/m13-backup-drill.json` | Backup→restore drill: row counts match after restore |
| `docs/evidence/m13-load.json` | Load probe: 13,647 req / 20s, 0 errors, p95 33ms (loopback, seeded catalog) |
| `docs/evidence/m13-sbom.txt` | Dependency inventory (direct deps, workspace-recursive) |
| `docs/security-review.md` | Threat→control matrix, M13 findings fixed, residual risks |
| `docs/openapi.generated.json` | Generated API contract (87 paths), regenerated from route schemas; CI-style no-drift enforced by openapi.test.ts |
| Test suites (216 API + 27 web unit/integration) | `pnpm verify` exit 0 |
| Mutation testing (kernel) | 91.72% killed (155/169), `pnpm --filter @agentstore/api test:mutation` |
| Playwright e2e | Journeys 7/7 × (Chromium desktop/mobile, Firefox, WebKit); axe 6/6 × (Chromium, Firefox, WebKit); visual baselines 3/3 (Chromium); real-catalog 6/6 |

## Definition-of-done checklist (brief §13 / FABLE §13)

- [x] Acceptance criteria per milestone met and evidenced above
- [x] Tests added per milestone; full suite passes (`pnpm verify`, command + result recorded in PROGRESS.md per milestone)
- [x] Typecheck, lint, build pass (root gate)
- [x] Feature run end-to-end (live API + DB; UI at 375/768/1280 via Playwright projects incl. Pixel 5)
- [x] Security checklist applied; self-review in docs/security-review.md (independent audit still recommended before real data)
- [x] Reviewer pass: hostile review of planning docs (pre-build) + per-milestone test suites acting as regression review; no separate reviewer subagent this session — recorded, not claimed
- [x] No secrets/debug/dead code in tree (`.stryker-tmp` untracked; probe scripts deleted; keys env-only)
- [x] PROGRESS.md updated per milestone; ADRs 0001–0006 in docs/adr/
- [x] Small milestone commits, pushed to MITfellow/Keepflow main

## Known limitations (candid, no spin)

1. **Real providers are test-mode/stand-in.** Payments (HMAC test provider), model (deterministic fake unless MODEL_API_KEY+MODEL_BASE_URL set), tools (stand-in executor), SMTP (absent — invites report `emailSent:false`). `/v1/meta` reports each honestly.
2. **Code execution is sandbox-only (WSL2).** Code-kind agents run in
   throwaway WSL2 processes: privilege-dropped (nobody), mount/PID/network
   namespaces (host drives hidden, egress blocked), scrubbed env, wall-time
   kill. ZIP packages import through the same scanner; declarative runs
   stay in-process bounded. Windows-native deployment without WSL2 makes
   code agents report `sandbox_unavailable` honestly.
3. **Semantic search is hashing-embedding based** (pgvector HNSW, 384-dim
   deterministic TF vectors blended with FTS+trigram; NDCG improved
   0.807→0.824 on the labeled set). Model-quality embeddings need a
   provider key.
4. **JS budgets:** auth/gallery routes ≤180KB first load; data routes 186–238KB (framework + mandated libraries set the floor; measured at P10, unchanged).
5. **Rate limiting is DB-backed** (shared across processes, migration
   0013); egress checks still resolve-then-connect at the gateway layer —
   pinned-IP fetch (`fetchPinned`) closes the check→connect window for
   callers that use it.
6. **DNS-rebinding TOCTOU** on egress checks until the sandbox egress proxy pins resolutions (documented in egress.ts).
7. **Load evidence is loopback/short-run.** 4h soak scripted (`scripts/load-test.mjs`) but not run for 4h; production capacity unproven.
8. **Hindi localization not shipped** — owner decision D-F6 (English-only). Roadmap's EN+HI criterion superseded by owner instruction.
9. **Deployment pending owner actions in Render:** attach `docs.keepflow.in` to the docs service, set blueprint build commands on manually-created services, clear build cache; Search Console token still not provided (`NEXT_PUBLIC_GSC_TOKEN` wired).
10. **Self-reviewed security only.** External audit required before handling real user data at scale.

## Verdict

Release-candidate complete for the early-preview scope defined by the
roadmap: a working storefront on a real catalog/search/billing/kernel/
gateway/runtime backend with measured quality gates. Production
readiness is explicitly **not** claimed until items 1, 7, 9 and an
independent security audit are closed.
