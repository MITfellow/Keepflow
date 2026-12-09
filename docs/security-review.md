# AgentStore security review (M13, self-conducted)

Date: 2026-12-09. Scope: apps/api (all routes), packages/contracts,
apps/web client data layer, scripts. Method: code review against
docs/06-threat-model.md + targeted tests. This is a self-review, not
an external audit.

## Threats → controls (implemented + tested)

| Threat | Control | Evidence |
|---|---|---|
| Credential stuffing / brute force | scrypt hashing; generic login errors (no enumeration); per-IP rate limit 10/min on /v1/auth/* → 429 + Retry-After | auth.flow, rateLimit tests |
| Session theft | httpOnly cookies, hashed-at-rest opaque tokens, Secure flag in production, server-side revocation on logout | auth.ts; flow tests |
| Cross-tenant access | Membership check on every workspace route; non-members get 404 (no existence leak) | flow suites per module |
| Privilege escalation via client fields | Identity only from server session; role checks for owner/admin mutations | kernel/billing/team suites |
| Prompt injection | Injection scanner flags hostile text; policy downgrades flagged actions to approval; grants still required | kernel corpus tests |
| SSRF / cloud metadata | Egress guard: https-only, no credentials, localhost/.local blocked, DNS-resolved private/loopback/link-local (incl. 169.254.169.254) blocked | gateway pure suite |
| Secret leakage | Vault envelope encryption (AES-256-GCM, per-secret DEK); DB-dump test proves zero plaintext; PII-free audit summaries; redaction of tool outputs | gateway suites |
| Webhook forgery / replay | HMAC verification (timing-safe), (provider,eventId) dedupe unique constraint, idempotent ledger posting | billing suites |
| Money bugs | Integer minor units everywhere; double-entry pairs sum to zero (property-tested); holds cannot exceed available balance; reconciliation endpoint flags tampering | billing suites |
| Package supply-chain attacks | Strict manifest validator (unknown fields, markup, credential URLs rejected), Ed25519 signature verification, content-hash idempotency, immutable published versions | catalog corpus (31 fixtures) |
| Error leakage | Uniform {error:{code,message}} envelope; 5xx messages generic; stack traces never sent | error handler (M8 regression-tested) |
| Oversized payloads | 1 MiB body limit; manifest canonical size cap 256 KiB; query/page bounds | validate.ts, index.ts |
| XSS via publisher text | Plain-text rendering + escaping in web; markup rejected at import | validator corpus |
| Dependency CVEs | pnpm audit --prod clean after fixes (below) | this review |

## Findings fixed in M13

1. **Auth rate limiting missing** → added per-IP sliding-window limiter (10/min) on /v1/auth/* with tests.
2. **Session cookie lacked Secure in production** → `secure` when NODE_ENV=production.
3. **Hidden helper route** `/v1/search/agents` removed (dead surface).
4. **Dependency advisories (5: 3 high, 2 moderate)**:
   - postcss (via Next) ≤8.5.22 → pnpm override to ^8.5.23.
   - zod <4.6.6 (memory exhaustion) → upgraded zod 3→4.6.6 across
     contracts/api/web; migrated `z.record` call sites and OpenAPI
     generation to Zod v4 native `toJSONSchema` (numeric bound
     normalization for Fastify's ajv dialect).
   - Re-audit after fixes: **no known vulnerabilities**.
5. Fastify validation-error serialization (found in M8) now handled by
   the app-wide error handler — verified again under Zod v4 schemas.

## Residual risks / accepted gaps

- **DNS rebinding (TOCTOU)** on egress: the guard resolves at check
  time; production must pin IPs through the sandbox egress proxy
  (M9 worker, deferred). Documented in egress.ts.
- **Rate limiter is in-memory, single-process.** Horizontal scale-out
  needs a shared store.
- **No real payment provider / SMTP / model keys** in this
  environment: test-mode payments, stand-in tools, deterministic
  model provider — each labeled, none faked (see /v1/meta).
- **Code-agent sandbox worker deferred** (M9): no arbitrary package
  code executes anywhere today; declarative runs are bounded and
  in-process. WSL2 sandbox limits stay as ADR-0004 until the worker lands.
- **Dev vault key fallback** when VAULT_MASTER_KEY is unset (local
  only, labeled in code; production must set it).
- **Self-review only.** Independent audit required before handling
  real user data at scale.

## Verification evidence

- API suite: 214 tests (see `pnpm verify`).
- Mutation score on kernel policy: 91.7% (Stryker).
- Search quality: recall@10 0.938 / NDCG@10 0.851 (docs/evidence/m4-search-eval.json).
- Load probe: 13,647 requests / 20s, 0 errors, p95 33 ms loopback (docs/evidence/m13-load.json).
- Backup/restore drill: counts match (docs/evidence/m13-backup-drill.json).
- Dependency audit: clean (pnpm audit --prod, 2026-12-09).
- Accessibility: axe suite 12/12 (zero critical/serious).

## Addendum (2026-12-09, independent review completion)

A fresh-context subagent security review found 1 critical, 6 high, and
several medium issues; all are fixed and regression-tested:

- Sandbox hardened: payload runs as `nobody` (setpriv), mount namespace
  hides host drives, PID namespace reaps daemons, proc/file ulimits;
  host-read and egress tests prove isolation.
- Code execution gates: trial dry-run never enters the sandbox; kill
  switch and installation are checked before any code runs.
- Webhooks fail closed in production (secret required), provider
  allowlisted to test-mode, payments bound to real invoices
  (workspace+amount must match), subscriptions start `pending` and
  activate only on paid webhook.
- Team-run reads/resume scoped by workspace; installations, billing
  mutations, tool connect/revoke, and team installs require
  owner/admin; admins can no longer mint owners.
- Gateway risk/scope derived server-side (client claims ignored unless
  manifest-trusted); grant risk ceilings; scope label boundaries;
  agent-bound grant matching.
- Billing races closed: partial unique indexes on idempotency keys,
  advisory-locked holds, atomic capture/release/redeem claims.
- Catalog trust: `verified` never self-asserted from manifests;
  suspension never reset by import; signing keys can be scoped per
  publisher; archive files stored only on fresh import.
- Approvals: atomic decide claim; self-approval forbidden in
  multi-member workspaces.
- Login timing equalized (dummy scrypt); CSRF Origin check for
  cookie-authenticated mutations; rate limiter counts before inserting
  (no lockout extension) with DB-shared store.
- Run creation places credit holds when the workspace has billing
  history (402 when unfunded); capture/release wired through
  resume/stop. Stored outputs redacted; export scoped to owned
  workspaces.
