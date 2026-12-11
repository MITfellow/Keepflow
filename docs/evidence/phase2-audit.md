# Phase 2 Program A — raw evidence

- **Date:** 2026-12-11
- **Repo:** `C:\Users\DELL\Desktop\AgentStore`
- **HEAD at audit:** `75c61e0` (`git log --oneline -3`: `75c61e0` CP1 → `34656af` D13 follow-ups → `e2addb4` UI polish). Tree dirty with B/C work (`M package.json`, `M packages/cli/src/*`, `?? services/local-core/`, `?? packages/cli/src/local.ts`) — untouched by this audit.
- **Tools:** file reads (whole-file for sampled modules), PowerShell + Python 3.11.9 scans (`$env:PYTHONIOENCODING='utf-8'`), `pnpm audit --prod`. `python3` on this host is the Microsoft Store stub; `python` (3.11.9) used instead. No servers started, no tests run, no files written except the two deliverables.

## 1. Dependency audit (verbatim)

Command (workdir repo root):

```text
pnpm audit --prod
No known vulnerabilities found
EXIT=0
```

Versions: Node `v22.22.1`, pnpm `10.20.0` (`node --version`, `pnpm --version`).

Workspace lifecycle scripts scan (all `**/package.json` excluding `node_modules`/`.next`, keys `postinstall|preinstall|install|prepare|prepublish|postpublish`): **0 hits**. `pnpm-workspace.yaml` (full):

```yaml
packages:
  - "apps/*"
  - "packages/*"
  - "services/*"
  - "agents/*"
  - "agents/flagship/*"
```

No `onlyBuiltDependencies` / `ignoreScripts` restriction present (transitive install scripts therefore run under pnpm defaults; enumeration **not done** — see audit Limitations).

## 2. Route inventory and authz sampling

Non-test `apps/api/src/routes/*.ts`: **27 files** (`auth, billing, catalog, devAgents, devAnalytics, devEngagement, devEvals, devFinance, devOidc, devOidcExchange, devOrgs, devPreview, devPricing, devReleases, devReview, devStudio, devTokens, gateway, installations, kernel, reviews, runs, search, teams, twoFactor, workspaceExtras, workspaces`).

`app|instance.(get|post|put|patch|delete)(` registration count (regex over non-test route files + `index.ts`): **237 total**. Per file: `index.ts 4, auth 5, billing 11, catalog 5, devAgents 7, devAnalytics 3, devEngagement 17, devEvals 6, devFinance 15, devOidc 2, devOidcExchange 4, devOrgs 17, devPreview 10, devPricing 5, devReleases 10, devReview 21, devStudio 9, devTokens 3, gateway 6, installations 20, kernel 8, reviews 8, runs 7, search 3, teams 7, twoFactor 5, workspaceExtras 11, workspaces 8`. `dev*` subtotal = **129 registrations**.

Auth helper mention scan (non-test `apps/api/src`): `requireAuth` ×71 occurrences across 12+ files; `requireMember` ×54; `assertMember` ×56; `requireReviewer` ×11 (`catalog/reviewGate.ts` 2, `routes/devEngagement.ts` 6, `routes/devReview.ts` 3); `verifyAssertion` ×8; `preHandler` ×217. Only `catalog.ts` and `search.ts` lack any auth mention — both verified GET-only (below).

Sampled handlers (whole-file or ranged reads):

- `routes/catalog.ts` (170 lines): `app.get` at `:56` (`/v1/agents`), `:84` (`/v1/agents/:slug`), `:102` (`/v1/agents/:slug/versions/:version`), `:120` (`/v1/publishers/:slug`), `:141` (`/v1/categories`). No mutations.
- `routes/billing.ts`: `const auth = requireAuth(databaseUrl)` (`:95`); money gate `requireBillingAdmin` owner/admin only (`:130-140`); topup calls it (`:206`); sampled routes carry `{ preHandler: auth }` (`:152,169,187`).
- `routes/devReview.ts`: bootstrap admin-only (`:258-259` `actor.role !== "admin"` → 403); decision handler order `reviewerGate` then `verifyBodyAssertion` then service (`:371-374`); same pattern for messages (`:399-400`); reads use `reviewerGate` without assertion (`:351`).
- `routes/devFinance.ts`: `app.post` statements/payouts/holds/disputes with `preHandler: [tokenPre, auth]` (`:337,360,390,459,496,541`).
- `routes/devEngagement.ts` reports: comment `:50-52` (queue read = session+`requireReviewer`; PATCH also WebAuthn); `verifyAssertion` call `:286`; `requireReviewer` at `:334,351`.

CSRF/CORS/defaults (`apps/api/src/index.ts`, whole-file read, 404 lines):

- `:115` `bodyLimit: 1_048_576`.
- `:96-99` `CORS_ORIGIN` split, `"*"` filtered out; `:149` `cors { origin: config.corsOrigins, credentials: true }`; defaults are six loopback origins (`:88-95`).
- `:121-131` onRequest hook: POST/PUT/PATCH/DELETE + `as_session=` cookie + present `Origin` not in allowlist → 403 `csrf_failed`. No-Origin (non-browser) requests pass by design.
- `:132` rate limit registered before routes; `:391` default host `127.0.0.1`.

SSRF (`apps/api/src/gateway/egress.ts`, whole-file read, 221 lines): https-only `:92-94`; credentials-in-URL blocked `:95-97`; `localhost`/`*.localhost`/`*.local` blocked `:99-101`; private IPv4 incl. `0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 100.64/10 CGNAT, 198.18/19, ≥224` `:33-47`; IPv6 loopback/ULA/link-local/`::ffff:` v4-mapped (decimal + hex) + NAT64 embedding `:49-71`; all-resolved-addresses-must-be-public `:117-121`; `fetchPinned` 10s timeout (`:190`), 1 MiB response cap (`:197-200`), pinned lookup + SNI (`:180-191`).

Secret handling scans (non-test `apps/api/src`): `process.env.*` ×30 lines (inventoried; key names only: `DATABASE_URL, MODEL_API_KEY, PAYMENT_PROVIDER_KEY, PAYMENT_WEBHOOK_SECRET, VAULT_MASTER_KEY, CORS_ORIGIN, NODE_ENV, PORT, HOST, SSO_*` via `oidcConfigFromEnv`, portal rate envs, `PORTAL_*`, `REPORT_DUE_DAYS`, `UPLOAD_DIR`, `FINANCE_TEST_FAIL_PAYOUTS`, `SIGNING_KEYS_JSON`, `REVIEW_RP_ID` — no secret values in source). `console.*` ×49 non-test lines; pattern `console.*(token|secret|password|api[_-]?key|authorization|cookie)` matched only `routes/devTokens.ts:181` handler-label text (no value). Vault: dev fallback key derived at `gateway/vault.ts:25`, production throw `:35-37`, 32-byte check `:41-43`. Token storage: `orgs/tokens.ts:197-198` `ask_live_` + 32 random bytes, SHA-256 hex stored; `:19,186` comments confirm hash-only. Cookies: `auth.ts:63` httpOnly true, `:64` sameSite lax, `:66` secure iff production; `routes/devOidc.ts:339,399-401,583-585,596-598` same pattern via `secureCookies`.

Outbound call sites (non-test `apps/api/src`, pattern `fetch(|axios|https.request|http.request`): **4 hits** — `auth/oidc.ts:67` defaultFetch passthrough (signal added by `fetchSignal` `:245-250`, default 10s `:243`); `auth/oidcExchange.ts:438` passthrough with `fetchSignal()` 10s at `:337-338,351`; `routes/devOidc.ts:337` passthrough, timeout threaded via `discover(..., { timeoutMs })` `:351-353`; `routes/devOrgs.ts:387` direct `fetch` with `AbortSignal.timeout(options.timeoutMs)` `:389`, `redirect: "manual"` `:388`, streamed byte cap `:394-407`. Plus `runtime/provider.ts:75` `AbortSignal.timeout(30_000)` (matched by timeout scan) and `gateway/egress.ts:190` `timeout: 10_000`.

## 3. Reliability scans

Idempotency mentions (non-test api src): 77 lines. Route replay caches (each `new Map`, `IDEM_TTL_MS = 24*60*60*1000`, `IDEM_CAP = 1000`, FIFO single evict, TTL enforced on read, `idempotency-replayed` header, 409 on key+body mismatch): `devAgents.ts:98-101`, `devEngagement.ts:173-175`, `devEvals.ts`, `devFinance.ts:208-211`, `devOrgs.ts:413-416`, `devPreview.ts`, `devPricing.ts`, `devReleases.ts`, `devReview.ts:124-126`, `devStudio.ts`, `devTokens.ts` (11 files; verified uniform caps by scan). DB-backed: `billing/ledger.ts:58,70-74,105-111` (unique-violation race → re-read winner), credit holds `:163-216`, capture/redeem/webhook keys (`billing/service.ts:235,341,363`; `billing/ledger.ts:266` `capture:${hold.id}`), runs (`runtime/service.ts:105-129`, scoped by workspace+key), finance (`finance/service.ts:640` unique-per-statement comment).

`new Map/Set` scan (non-test): 74 hits. Per-request locals excluded from concern (e.g. `catalog/service.ts:545`, `finance/service.ts:906-987` aggregations). Server-lifetime structures:

| Structure | Location | Bound? |
|---|---|---|
| WebAuthn `challenges` | `catalog/reviewGate.ts:396` | 1 entry/user (overwrite `:400`); expired linger until consume/overwrite (`:411-415`) |
| Route `idem` ×11 | see above | Cap 1000 + 24h TTL-on-read; expired not proactively swept |
| Rate-limit memory | `rateLimit.ts:176` | Keys never deleted; arrays filtered on access (`:231,242`). DB path prunes (`:201-203`) |
| Org-create hits | `routes/devOrgs.ts:421` | Keys never deleted; arrays filtered (`:425-431`) |
| OIDC discovery cache | `auth/oidcExchange.ts:311,385` | No cap; TTL 10m checked on get (`:368-369`); key = configured issuer |
| Engagement sentinel | `routes/devEngagement.ts:158,164-166` | Single constant string; bounded |

Outbox (`catalog/outbox.ts`, whole read, 242 lines): `emitOutbox` 1ms-apart stamps `:44-55`; `drainOutbox` limit default 100 (`:149`), consume-before-stamp `:156-162`, stop-at-first-failure returns `failedAt` `:160`; relay 2s unref'd, overlap-skipped (`:201-236`). Webhooks (`engagement/service.ts`, 1554 lines): backoff `2^exp` min × jitter [0.8,1.2), exp capped 10 (`:1035-1040`); `WEBHOOK_MAX_ATTEMPTS=5`, `WEBHOOK_AUTO_DISABLE_FAILURES=10` (`:1025-1026`); lease claim 2m (`:1346-1359`); SSRF re-assert (`:1366`); worker 30s limit 20 (`:1461-1488`); consumer dedupe check `:1526-1539`, admitted non-atomicity `:1500-1503`.

Reviewer gate (`catalog/reviewGate.ts`, whole read, 527 lines): tier ranks `:49-63`; `requireReviewer` `:85-113` (503 prod-without-OIDC `:105-111`); CBOR strictness `:146-236`; rpId-hash + UP + ES256/P-256 checks `:296-324`; sign-count strictly-increasing with 0/0 first-use allowance `:505-509`; challenge timing-safe `:411-420`.

## 4. Performance evidence (files as recorded)

`docs/evidence/d13-load.json` (full): label “short-run probe (25s), local dev stack, not a soak” (`:2`); concurrency 8; total 9795; errors 0; statusCounts `{200: 8336, 404: 1459}`; mean 20.364ms; p50 19.598; p95 38.119; p99 58.323; max 351.56; rps 391.427; at `2026-12-10T11:29:51.750Z`.

`docs/evidence/m13-load.json` (full): note “Local loopback load probe … seeded 10-agent catalog … Production capacity requires staging measurement” (`:2`); 20s, concurrency 10, 13647 requests, 0 errors, mean 14.6, p50 12.5, p95 33.0, p99 52.4, rps 682.35; at `2026-12-09`.

`docs/evidence/m13-soak-4h.json`: command `node scripts/load-test.mjs http://127.0.0.1:8080 14400 5`; requests 9592173; errors 220394; errorRate 0.022976…; mean 7.50ms; p95 23.52; p99 41.39; rps 666.12; honestyNote states window was NOT clean-room, server restarted repeatedly, parallel suites contended the same WSL2 PostgreSQL, 2.30% error rate measures contended environment, clean re-soak required before production readiness.

Catalog code (reads): `catalog/service.ts` (623 lines) — `publishedRows` `:288-314` (join agents×versions×publishers, `state='published' AND suspended=false`, **no LIMIT, no latest-only**; per-row `AgentDetailSchema.safeParse` `:310`); `listCatalog` `:389-464` (full load `:390`, in-memory filter/sort, offset slice `:456`); `getAgentDetail` `:466-585` (sequential bounded queries `:471,478,492,517,532`, batched `inArray` `:532`, editorial guarded try/catch `:565-583` degrading only on missing-table errors); `getPublisher` `:587-610` (full load `:594`, count deduped via `Set` `:596`, list not deduped `:605-607`); `listCategories` `:612-623` (full load `:615`). Publish paths never demote priors: approve `reviewDecisions.ts:428-438`, scheduled `:646-656`, rollback `:967-977` with rationale `:963-966` (“every other published row stays intact as history”); `transitionVersion` single-row (`service.ts:230`); schema only `unique(agentId, version)` (`db/schema.ts:158`); no published-unique found in any `apps/api/drizzle/*.sql` (scan). Search: `search/service.ts:85` conditions, query `:158-173` (no LIMIT/latest), slice `:175-178`, autocomplete `LIMIT 5` `:229-238` (duplicates possible), facets 50-cap comment `:264-268`. Existing list test single-version only (`catalog/service.test.ts:144-146` `total` = 1). Rate-limit DB path queries per bucket: DELETE expired (`rateLimit.ts:201-203`), COUNT (`:204-208`), oldest-if-blocked (`:212-218`), INSERT (`:224-228`); `WINDOW_MS=60_000` (`:48`).

## 5. Accessibility — tokens and computed contrast

Current token values (Verified reads):

| Token | web `apps/web/src/design/tokens.css` | developer `apps/developer/src/app/globals.css` | review `apps/review/src/app/globals.css` | ui `packages/ui/src/tokens.css` |
|---|---|---|---|---|
| `--text` | `#1d1d1f` `:16` | `#1d1d1f` `:16` | `#1d1d1f` `:13` | `#1d1d1f` `:28` |
| `--text-2` | `#6e6e73` `:17` | `#6e6e73` `:17` | `#6e6e73` `:14` | `#6e6e73` `:29` |
| `--text-3` | `#767676` `:18` (dark `#6e6e73` `:75`) | **absent** (`:8-24` defines text/text-2 only) | **absent** (`:5-26`) | `#8a8a8e` `:30` (dark `#6e6e73` `:88`) |
| `--warning` | `#9a4e00` `:23` | `#9a4e00` `:22` | — | `#b25e00` `:35` |
| `--line` | `rgba(0,0,0,.08)` `:14` | `rgba(0,0,0,.08)` `:14` | `#d2d2d7` `:9` | `rgba(0,0,0,.08)` `:26` |
| `--line-strong` | `rgba(0,0,0,.45)` `:15` | `rgba(0,0,0,.45)` `:15` | `#767676` `:10` | `rgba(0,0,0,.16)` `:27` |
| `--accent` / `--accent-text` | `#0071e3`/`#0066cc` `:19-20` | `#0071e3`/`#0066cc` `:18-19` | `#0066cc`/`#004f9f`(hover) `:15-16` | `#0071e3`/`#0066cc` `:31-32` |

Cascade (Verified): `apps/developer/src/app/layout.tsx:5-7` imports `@agentstore/ui/tokens.css`, then `ui.css`, then `./globals.css` — developer globals win where defined; undefined `--text-3` falls through to ui value. Review imports only its globals (`layout.tsx:4`). Placeholders: `packages/ui/src/ui.css:220-221` `color: var(--text-3)`; filled input `border:0; background: var(--surface-2)` (`:211-213`), focus `box-shadow 0 0 0 2px var(--accent)` (`:224-227`). Review inputs `.input/.textarea/.select { border: 1px solid var(--line-strong) }` (`globals.css:268-273`); `.btn-secondary { border-color: var(--line) }` (`:294-298`). Web globals contain no `::placeholder` rule (scan); review globals contain 0 `placeholder` occurrences (scan). D1 spot-verification: `min-height:44px` at `ui.css:149,156,310,558,759`; D5 override `apps/developer/src/app/globals.css:1886` (comment `:1880-1885`).

Contrast computed today (Python WCAG 2.x relative luminance; rgba composited in sRGB over background). Method cross-check: old-token results reproduce `d13-a11y.md:51-69` exactly (e.g. text-2/white 5.07, old warning/grouped 4.29, old line-strong blend 1.45).

| Pair | Ratio | AA verdict |
|---|---|---|
| `--text #1d1d1f` / `#ffffff` | 16.83:1 | pass normal |
| `--text-2 #6e6e73` / white | 5.07:1 | pass normal |
| `--text-2` / `#f5f5f7` | 4.66:1 | pass normal |
| web `--text-3 #767676` / white | 4.54:1 | pass normal (barely) |
| web `--text-3` / `#f5f5f7` | 4.17:1 | **fail normal** |
| ui `--text-3 #8a8a8e` / white | 3.44:1 | **fail normal (D3 open)** |
| ui `--text-3` / `#f5f5f7` | 3.16:1 | **fail normal (D3 open)** |
| `--accent-text #0066cc` / white | 5.57:1 | pass normal |
| `--accent #0071e3` / white (= white on accent) | 4.70:1 | pass normal + non-text |
| `--success #1a7f37` / white | 5.08:1 | pass |
| warning OLD `#b25e00` / white | 4.67:1 | pass |
| warning OLD / `#f5f5f7` | 4.29:1 | **fail normal (D4, ui token)** |
| warning NEW `#9a4e00` / white | 6.06:1 | pass |
| warning NEW / `#f5f5f7` | 5.57:1 | pass (D4 fixed in web/dev) |
| `--danger #d70015` / white | 5.38:1 | pass |
| review danger `#b3261e` / white | 6.54:1 | pass |
| review `--line-strong #767676` / white | 4.54:1 | pass non-text (inputs fixed) |
| review `--line #d2d2d7` / white | 1.51:1 | **fail non-text (decorative + btn-secondary)** |
| `rgba(0,0,0,.45)` blend `#8c8c8c` / white | 3.36:1 | pass non-text (D2 fixed web/dev) |
| `rgba(0,0,0,.16)` blend `#d6d6d6` / white | 1.45:1 | **fail non-text (old ui value)** |
| `rgba(0,0,0,.08)` blend `#ebebeb` / white | 1.19:1 | decorative hairline |
| dark `--text-3 #6e6e73` / `#000000` | 4.14:1 | **fail normal** |
| dark `--text-3` / `#1c1c1e` | 3.36:1 | **fail normal** |

D-item status vs `d13-a11y.md:80-88` + resolution `:113-124`: **D1 fixed** (Verified above), **D5 fixed** (Verified override), **D2 fixed for inputs** in web/dev/review (3.36/3.36/4.54; residual btn-secondary/filled-input boundaries = finding A-10), **D4 fixed in web/dev** (6.06/5.57; ui token itself still old = A-11), **D3 open** via ui token + grouped backgrounds + dark (A-08/A-11), **D7** (TITLES 503 disagreement, Low) not re-verified this slice. Still NOT DONE per `d13-a11y.md:12-28`: manual keyboard, screen-reader pass, axe/DOM probe for portal apps (no Playwright config in either portal app), 375/768/1280 screenshots, dark-mode activation in portal hosts, zoom/reflow, forced-colors.

## 6. Docs accuracy counts

- `docs/01-requirements.md`: unique `R-\d{3}` = **215** (`R-000`…`R-214`; `R-000` occurrence is a range/header artifact — `TRACEABILITY.md:3` cites R-001…R-214 = 214).
- `docs/sdk/01-requirements.md`: unique `S-\d{3}` = **150** (`S-001`…`S-150`).
- `docs/portal/01-requirements.md` (305 lines): unique `P-\d{3}` = **217** (`P-001`…`P-217`); ranges table `:16-29`; status `:3` still “Planning baseline … do not claim the portal exists yet”; ID convention `:9`.
- `TRACEABILITY.md` (65 lines): `R-` rows = 1 rollup (`:15 planned (pre-M0)`) + 13 coverage rows (`:21-33`, all verified-count `0`); `S-` rows = 21 rollups (`:44-65`, all `implemented`, word `verified` appears ×2 incl. parenthetical/definition); `| P-` rows = **0**.
- OpenAPI: `docs/portal/openapi-dev-v1.yaml` 2-space path keys = **118 paths** (matches CP1 `phase2-cp1.md:25` “~118”); operations by 4-space-indent heuristic ≈ **145**. `docs/openapi.generated.json`: ` paths` = **87**, operations = **102**, prefixes `{v1: 85, healthz: 1, readyz: 1}`, `/dev` paths = **0** (computed by JSON parse). Generator `apps/api/src/openapi/generate.ts:8-18` builds full app (`:12`) and writes that file; `:9` claims CI re-run diff (aspirational wording “once the remote exists”). `apps/api/package.json:16` script `openapi:generate`. Generation was **not** re-run (would modify a non-deliverable file).
- `render.yaml`: services `keepflow-marketing` (`:36`), `keepflow-docs` (`:64`), `agentstore-app` (`:92`), `agentstore-api` (`:106`, migrate in start `:109`), `agentstore-developer` (`:126`). `docs/LAUNCH.md:100-101` (“Developer Portal … not in this blueprint yet”) contradicts `:126`; `:92-93` journal `0000–0031`. Actual `apps/api/drizzle/` listing: 49 entries incl. `meta/`, up files `0000_certain_white_queen.sql` … `0032_reports_deadline.sql` (33 ups). `docs/audit-report-portal.md:32` also `0000–0031`; `:27` lists outbox stamp-before-consume as follow-up; `:19` G14 “deadline clock + completion receipt still D13-follow-up” — both superseded by `34656af` per `PROGRESS.md:7` and `catalog/outbox.ts:13-19`.
- `README.md` (repo root, titled “frontend (apps/web)” `:1`): `:14` dev URL `:3000` (fresh-clone default for `next dev`; CP1 live web was `:3100` via local env — port is env-dependent, root `package.json` `dev` = `pnpm --filter @agentstore/web dev`). Mock-default disclosure `:38-41` with honest real-mode limitations `:74-78`.

## 7. Test determinism scan

Own test files scanned: `apps/api/src` test-ish (`*.test.ts`) = **58 files**; `services/runtime-host/test` + `src` tests + `packages/arp-spec/test` (excluding `node_modules`) = **15 files**. First runtime-host pass was polluted by symlinked `node_modules` (zod/arp-spec copies) and discarded; counts below are own-code only.

`apps/api/src` tests: `setTimeout` ×2 in 2 files (`engagement/outboxConsumer.flow.test.ts:402` bounded poll — deadline `Date.now()+3_000` `:393`, 100ms `:402`, relay tick 2s; `runtime/sandbox.test.ts` inside agent-code fixture string, not a harness sleep); `sleep` ×1 (same sandbox fixture context); `Date.now` ×88 in 35 files (predominantly unique stamps, e.g. `catalog/service.test.ts:30`); `Math.random` **×0**; `new Date()` ×18 in 7 files.

`services/runtime-host` own tests: `setTimeout` ×3 harness helpers (`test/m3-verification.test.ts:67`, `test/m5.test.ts:69`, `test/redteam.test.ts:54` — `realSleep` used by bounded `waitFor` poll 15s/5ms, `m3-verification.test.ts:66-79`); `sleep(` ×9 all `ctx.sleep` durable virtual time (`m3-verification.test.ts:407,712,762,813,868`, `arp-spec/test/nondeterminism.test.ts:557`); `Date.now`/`Math.random` only in `arp-spec/test/nondeterminism.test.ts` as labelled fixtures ND-02 (`:276,279`), ND-03 (`:289,292`), legitimate memoized control C4 (`:597,610`), plus harness `setTimeout` race guards (`:94,135,147,453,482`). API test runner is serial: `apps/api/package.json` `test` = `vitest run --passWithNoTests --no-file-parallelism`.

## 8. Commands run (complete list)

1. Directory/file reads: CP1 evidence, ADR-0017, `PROGRESS.md` (top 120 lines), portal audit report, `d13-a11y.md`, `index.ts`, `reviewGate.ts`, `outbox.ts`, `engagement/service.ts`, `egress.ts`, `vault.ts`, `devTokenAuth.ts` (head), `catalog/service.ts` (ranged), `search/service.ts` (ranged), `reviewDecisions.ts` (ranged), `routes/catalog.ts`, `routes/billing.ts` (ranged), `routes/devReview.ts` (ranged), `rateLimit.ts` (ranged), `auth/oidcExchange.ts` (ranged), `routes/devOrgs.ts` (ranged), token CSS ×4 files, `README.md`, `docs/LAUNCH.md` (head), `TRACEABILITY.md`, load/soak JSONs, `openapi/generate.ts`.
2. `python --version` → 3.11.9; `node --version` → v22.22.1; `pnpm --version` → 10.20.0.
3. Python scans: route/auth inventories (§2), console/env/fetch/timeout/Map/idempotency scans (§2–3), catalog/search published-pattern scans (§4 params), token/placeholder/import greps (§5), requirement/OpenAPI/route counts (§6), lifecycle-script + workspace scan (§1), determinism scans (§7), Drizzle listing, `git log --oneline -3` + `git status --short`, `git rev-parse --short HEAD` → `75c61e0`.
4. Contrast computation: inline Python WCAG luminance (script logic reproduced by the table in §5; rgba blends composited in sRGB).
5. `pnpm audit --prod` (§1 verbatim).

Not run: `pnpm verify` / typecheck / tests / lint / build / `openapi:generate` (would exceed read-only + two-file mandate against a tree containing concurrent B/C work); no servers, no live probes, no browser/axe runs.
