# Portal threat model — AgentStore Developer Portal

- **Status:** Draft for implementation. Extends, does not replace,
  `docs/06-threat-model.md` (platform threat model) and
  `docs/security-review.md` (implemented platform baseline, incl. the
  2026-12-09 addendum). Where this document and those two files disagree,
  those two files win for the existing platform surfaces; this document
  wins for new portal surfaces until the platform documents are amended.
- **Date:** 2026-12-09
- **Scope of this document:** the Developer Portal surfaces listed in §1
  only. The platform threat model already covers auth/sessions, the
  kernel, the tool gateway/vault, runs/sandbox, billing ledger, search,
  reviews/stats, and the audit log at platform level; this document
  re-states portal-specific threats, controls, residual risk, and the
  tests that prove each control. A control listed here without a test in
  §8 does not exist yet.

## 0. Verified platform facts this model builds on

These are the current platform state (per the shared platform facts and
`docs/security-review.md` addendum). Portal code must reuse these
controls, not re-implement weaker copies.

- Fastify API + PostgreSQL (Drizzle). Session cookies `HttpOnly`,
  `SameSite=Lax` (today, `auth.ts`), `Secure` in production; **Origin
  checks only on cookie-authenticated mutations — there are NO CSRF
  tokens on the platform today**; scrypt passwords with dummy-scrypt
  login timing equalisation; per-IP DB-backed rate limiting **on
  auth endpoints only** (counts before inserting, so attackers cannot
  extend their own lockout window for others). `SameSite=Strict` for
  portal/review sessions is a **portal hardening decision** in this
  model (§1.4, §3.1), not an existing platform control.
- Kernel: deny-by-default policy engine, scoped grants derived
  server-side, approvals bound to the **run only** (no step/request-hash
  binding exists today), kill switch.
- Gateway: AES-256-GCM vault envelopes (per-secret DEK), secret
  redaction in stored outputs/logs, SSRF guard — https-only, no embedded
  credentials, private/loopback/link-local/metadata addresses blocked
  **including hex and NAT64-encoded forms**, DNS-resolved checks. The
  `fetchPinned` library exists, but gateway execution today is a
  **stand-in using `assertPublicHttpsUrl` only** — pinned-IP fetch is
  not wired into the gateway execution path yet (§5.7).
- Runtime: declarative agents run in-process but bounded (validator,
  kernel-checked tool calls, spend/step caps). Code agents run **only**
  in the hardened WSL2 sandbox (`unshare` net/mount/pid namespaces,
  `setpriv` to `nobody`, env scrubbed, timeouts, host drives hidden).
  Sandbox strength depends on the host — see §7 and ADR-0004. There is
  no code path that runs publisher code in the API/worker process, and
  the portal must not add one (including "temporarily, for debugging").
- Billing: double-entry ledger (integer minor units, pairs sum to zero,
  property-tested), idempotency keys with partial-unique indexes,
  advisory-locked holds, atomic claim/capture/release, webhook HMAC
  verification (timing-safe) + `(provider,eventId)` dedupe + invoice
  binding (workspace+amount must match), subscriptions `pending` until
  a paid webhook activates them. Payments are **test-mode only**.
- Audit: hash-chained, append-only. **No verify implementation exists
  today** — there is no audit verification job; tampering is detectable
  in principle from the chain, and the portal adds a verify-integrity
  job (§5.9).
- Package import: strict manifest validator (unknown fields, markup,
  credential URLs rejected), Ed25519 signature verification,
  content-hash idempotency, immutable published versions, size limits
  (1 MiB body, 256 KiB canonical manifest), entrypoint rule.
- Search: FTS + trigram + pgvector, parameterized queries, bounded DSL.
- Known platform gaps carried into portal scope: **no orgs, no 2FA
  yet** — the portal adds them (§5.6). Human OIDC SSO sessions exist
  (§3.4); what does not exist is finance scoping via token exchange.
  No real payment provider. Self-review only; no independent audit yet.

Families of claims in this document are labelled, following
`docs/06-threat-model.md` honesty rules: a control described as
**existing** was verified on the platform per the facts above; a
control described as **portal-required** must be built and tested
before the corresponding surface ships; anything else is **Unknown**.

---

## 1. Scope, assets, actors, trust boundaries

### 1.1 In-scope surfaces

| # | Surface | What it does | New portal risk it introduces |
|---|---|---|---|
| 1 | **Portal web** | Publisher-facing web app: org onboarding, listings, versions, namespaces, settings, members | browser-session attacks against high-value publisher accounts; CSRF on money-adjacent forms |
| 2 | **Review console** | Internal reviewers approve/reject/suspend listings and versions | insider abuse; untrusted publisher content rendered to privileged staff |
| 3 | **Dev API (`/dev/v1`)** | Versioned programmatic API for publishers (listings, versions, submissions, stats, finance reads) | a second API surface with token auth; easy to get authz subtly wrong |
| 4 | **CLI / SDKs** | `agentstore` CLI and SDK libraries on publisher machines and in CI | token theft from developer machines; supply-chain compromise of the tool itself; typo-squatted packages |
| 5 | **Uploads / media pipeline** | ZIP agent packages, screenshots, logos, videos, docs | hostile files parsed by trusted infrastructure |
| 6 | **Studio / eval sandbox runs** | Publisher IDE-like studio; dynamic permission-honesty runs; eval harness with an LLM judge | deliberately executing untrusted publisher code; judge manipulation |
| 7 | **Webhook delivery** | Platform → publisher endpoint notifications (submission received, review decided, payout sent, …) | SSRF by configuration; forged/replayed events |
| 8 | **Analytics pipeline + query API** | Event ingestion, aggregation, publisher-facing metrics | re-identification of consumers; fake metrics fed back into the store |
| 9 | **Finance / payouts** | Publisher earnings ledger views, payout destinations, payout release | direct money theft via account takeover |

Out of scope (unchanged from `docs/06-threat-model.md`): consumer
storefront runtime execution (covered by platform A1–A15), model
provider security, and legal/tax compliance (see §7 — legal drafts are
not a security control and are not claimed as one).

### 1.2 Assets worth protecting (portal additions to 06 §1)

| Asset | Why it matters |
|---|---|
| Org identity, roles, membership | takeover = control of every listing and payout in the org |
| API/dev tokens, CI OIDC trust, CLI credentials | silent, scriptable account access |
| Package signing keys (publisher + platform) | forged "published" versions |
| Namespace reservations (org/agent slugs) | impersonation, typosquatting, consumer deception |
| Payout destination (bank) details, finance tokens | direct theft of publisher earnings |
| Review decisions + internal reviewer notes | manipulation of what reaches consumers; leak = publisher gaming |
| Eval suites, baselines, judge outputs | fabricated quality claims |
| Raw consumer analytics events | privacy; re-identification |
| Webhook endpoint secrets | forged platform events to publisher systems |
| Listing content + media | stored-XSS vector against consumers and reviewers |
| Ledger / payout records (portal views) | money; existing ledger integrity carries over |
| CLI/SDK release artifacts | one compromised release reaches every publisher machine |
| Audit log (portal events added) | accountability for insider and takeover actions |

### 1.3 Actors

| Actor | Capabilities | Goals |
|---|---|---|
| **Malicious publisher** | legitimate org, tokens, uploads, studio runs, webhooks, analytics queries | ship a lying/malicious agent; exfiltrate consumer data; inflate metrics; evade review |
| **Compromised publisher account** | attacker's hands on a legitimate publisher's session/token/CI | publish a malicious version under a trusted name; redirect payouts; steal signing keys |
| **Malicious consumer** | legitimate consumer workspace; can install, run, review, report | fake installs/reviews; report-bomb competitors; probe tenant isolation |
| **Malicious insider / reviewer** | review console access; possibly DB/ops access | approve bad listings (bribery/collusion); leak internal notes; tamper with money/audit data |
| **External attacker** | no account; internet only | credential stuffing, SSRF scanning, upload exploitation, token guessing, metadata theft |
| **Compromised CI** | publisher's CI environment, incl. its OIDC identity | mint dev tokens / publish versions / read secrets the CI can reach |
| **Automated botnet** (subset of external) | scale, not sophistication | stuffing, scraping, scan-and-spray SSRF, fake-account farming |

A compromised publisher *account* and a malicious publisher are
different problems: the first is defeated by 2FA, step-up auth, token
scoping, and anomaly detection (§5.6); the second by review, scanning,
the permission-honesty run, and immutable versions (§5.1–5.5).

### 1.4 Trust boundaries

1. **Internet → portal/API.** All input hostile: form fields, JSON,
   uploads, webhook bodies, analytics query parameters.
2. **Browser session → server.** Cookies are ambient authority:
   `Origin` checks (existing platform control; platform sessions are
   `SameSite=Lax` with **no CSRF tokens today**) plus, as a **portal
   hardening decision**, `SameSite=Strict` portal/review sessions and
   CSRF tokens must cover every portal mutation, including finance.
3. **Org ↔ org (tenant isolation).** Portal tenancy is `org_id` on
   every publisher-owned row plus PostgreSQL RLS — **no RLS exists
   today** (verified); migration 0017 adds workspace + org policies.
   *Portal-required design point:* the
   mapping between portal orgs and platform workspaces must be explicit
   and tested — an org check must never be satisfied by a workspace
   check or vice versa. Cross-org reads return 404, not 403 (no
   existence leak — existing platform behaviour in `security-review.md`).
4. **Publisher org ↔ consumer workspace.** A publisher sees only
   aggregated, thresholded consumer analytics (§5.11) — never raw
   consumer data, never another publisher's data.
5. **Portal → `/dev/v1` + CLI.** Token-authenticated, no browser
   session involved. Tokens are bearer credentials: hashing at rest,
   scopes, expiry, and revocation are the only protections (§3.4).
6. **Publisher CI → token exchange (OIDC).** Short-lived CI tokens
   only; the CI identity itself is trusted exactly as far as its
   configured repo/workflow/environment claims (§3.4, §5.6).
7. **Upload plane → parsers → object storage → serving.**
   Quarantine → scan/validate → promote. Nothing uploaded is executed
   or served in its original form (§3.5).
8. **Studio/eval → sandbox → egress.** Publisher code executes only in
   the WSL2 sandbox; the only network path is the egress proxy with the
   existing SSRF guard. Declarative agents stay bounded in-process
   (existing platform rule).
9. **Platform → publisher webhook endpoint.** The endpoint URL is
   publisher-controlled input to a platform-initiated request: SSRF
   surface (§5.7, §3.7).
10. **Analytics ingestion → aggregation → query API.** Raw events are
    visible only inside the pipeline; publishers query aggregates
    subject to k-anonymity and budgets (§3.8).
11. **Portal → payout provider / bank details.** Highest-value egress;
    step-up auth + hold + notify (§3.9, §5.6).
12. **Review console → untrusted listing content.** Reviewer browsers
    are privileged; publisher content must be rendered sandboxed
    (§3.2, §5.9).
13. **Signing keys → consumers.** A valid signature is a trust claim;
    key compromise must be revocable with retroactive flagging (§5.6).
14. **Operator/insider → production data.** Fully audited, hash-chained;
    no silent edits (§5.9).

---

## 2. Portal security invariants (carried over + new)

Carried over unchanged from `docs/06-threat-model.md` §8 / platform
invariants: agents run only in the sandbox; deny-by-default scoped
grants; every agent action logged; tenant isolation; success rates
computed server-side with sample size and date; money idempotent and
auditable in integer minor units; published versions immutable;
trust copy in plain language.

New portal invariants:

1. **No portal surface executes publisher code outside the sandbox.**
   Studio "run" and the permission-honesty run follow the same rule as
   consumer runs. Convenience/debug exceptions are forbidden.
2. **No score, stat, or status is publisher-writable.** Installs,
   runs, reviews counts, eval scores, success rates, and verification
   badges are computed server-side from logged rows. A publisher-
   submitted field claiming any of these is rejected, never stored.
3. **Reviewer independence is enforced by the system, not by policy
   text.** Conflict-of-interest blocks are code with tests (§5.9).
4. **Every URL the platform fetches passes the same egress guard at
   creation time and at use time** (§5.7). No surface gets its own
   weaker URL checker.
5. **Money-adjacent changes require step-up auth.** Payout-destination
   change, manual transfer, org/member deletion, dev-token and
   signing-key rotation, and finance-token minting are never
   single-factor actions (§5.6).
6. **Uploaded content is never served as-uploaded.** Re-encoded media,
   sanitized text, separate serving origin (§3.5).
7. **Test-mode money is labelled test-mode everywhere.** No portal copy
   may imply real payouts exist while payments are test-mode (§7).

---

## 3. STRIDE per component

Notation: **S**poofing, **T**ampering, **R**epudiation, **I**nformation
disclosure, **D**enial of service, **E**levation of privilege.
"Existing" = verified platform control (§0). "Portal-required" = must be
built and covered by the §8 tests before that surface ships.

### 3.1 Portal web

| | Threats (portal context) | Mitigations |
|---|---|---|
| S | Credential stuffing against publisher accounts (high-value targets) | Existing: scrypt + dummy-scrypt timing equalisation, per-IP DB rate limit on `/v1/auth/*`, generic login errors. Portal-required: 2FA mandatory for all write-capable roles (§5.6); anomalous-login detection + alert; passkey/WebAuthn preferred where platform supports it |
| T | CSRF on state-changing forms (change payout destination, invite Owner, rotate keys) | Existing: `Origin` checks only, `SameSite=Lax`, **no CSRF tokens today**. Portal-required: `SameSite=Strict` portal sessions + CSRF tokens (portal hardening decision, §1.4) and step-up re-authentication for the §5.6 action list on top of that (CSRF protection alone does not stop a hijacked session) |
| R | "I never changed the bank account" disputes | Existing: hash-chained append-only audit with actor + result. Portal-required: every payout/key/member/org mutation audited with before/after masked values; audit UI scoped to org Owners |
| I | Session/cookie theft via XSS or subdomain takeover; error messages leaking org existence | Existing: `HttpOnly` cookies, hashed-at-rest opaque tokens, server-side revocation, uniform error envelope, no stack traces. Portal-required: strict CSP (§5.8), 404-not-403 cross-org, sensitive values (full bank details, token secrets) never rendered back in full |
| D | Login/form flooding; expensive listing-page queries | Existing: per-IP rate limits, body-size caps, pagination bounds. Portal-required: per-account and per-org rate limits in addition to per-IP; query cost caps on portal list endpoints |
| E | Member role escalation via mass-assignment (`role=owner` in a create-member payload); invite-link abuse | Existing: strict Zod schemas, unknown fields rejected; identity from server session only; admins cannot mint owners (addendum fix). Portal-required: role matrix tests for every portal endpoint (§8); invites single-use, expiring, bound to the invited identity |

**Residual risk:** a fully hijacked session with the victim physically
present (malware on the publisher's machine) can still perform actions
the user approves at step-up prompts. Mitigated, not eliminated, by
passkeys and anomaly alerts. **Tests:** auth flow suite extended with
2FA/step-up cases; CSRF + Origin regression tests per portal mutation;
role-matrix property tests; cross-org 404 tests.

### 3.2 Review console

| | Threats | Mitigations |
|---|---|---|
| S | Reviewer account takeover → rubber-stamped approvals | Portal-required: hardware-key (WebAuthn) auth mandatory for reviewer/admin roles; step-up for approve/suspend/publish actions on Tier-3 listings |
| T | Reviewer alters a submitted package or its metadata in-flight | Existing: immutable versions, content-hash idempotency. Portal-required: console renders from stored hashed artifacts; any re-upload creates a new version requiring re-review |
| R | Reviewer denies approving a bad listing ("someone else did") | Existing: hash-chained audit. Portal-required: decision records reviewer id, timestamp, checklist evidence links, and the exact artifact hash reviewed; decisions bound to hash so a swapped artifact cannot inherit an approval |
| I | Internal notes / scan findings leaked to publisher; another publisher's listing visible to reviewer without need-to-know | Existing: internal fields separate from public output. Portal-required: reviewer sees only assigned queue items; internal notes never in any publisher-facing payload (contract-tested) |
| D | Queue flooding with junk submissions exhausting reviewers | Portal-required: per-org submission rate limits and quotas (§5.14); automated pre-scan rejects malformed/hostile submissions before human queue |
| E | Reviewer privilege used to extract data or self-approve | Portal-required: conflict-of-interest block (§5.9), two-reviewer rule for Tier 3, random re-review of a sample of approvals, full audit |

**Residual risk:** two colluding reviewers can still pass a bad Tier-3
listing; detection relies on random re-review and post-hoc audit, not
prevention. **Tests:** conflict-block unit + integration tests (reviewer
∈ publisher org, reviewer authored the package, reviewer shares payout
destination) must all deny; two-reviewer enforcement test; audit-chain
verification over console actions; XSS fixtures rendered in console
context (§5.8).

### 3.3 Dev API (`/dev/v1`)

| | Threats | Mitigations |
|---|---|---|
| S | Forged identity via client-supplied org/user ids | Portal-required: identity resolved only from the presented token's server-side record (org, scopes, expiry); any `org_id`/`user_id` in the body is ignored or rejected — never trusted |
| T | Mass-assignment (`verified=true`, `score=…`, `state=published`) on create/update | Existing pattern: strict Zod, unknown fields rejected. Portal-required: explicit allowlisted writable fields per endpoint; server-derived fields (`state`, scores, stats) rejected if present |
| R | Publisher claims platform lost a submission | Portal-required: every mutation returns a server id + is audit-logged with token id (never the token secret); idempotency keys on creates (duplicate = original result, existing billing pattern) |
| I | Error leakage; cross-org reads enumerating slugs | Existing: uniform `{error:{code,message}}`, generic 5xx. Portal-required: 404-not-403; list endpoints scoped to token's org; no other-org ids in any response |
| D | Expensive queries, upload floods, retry storms from buggy/compromised clients | Portal-required: per-token + per-org rate limits (**portal-new** requirements; today the DB-backed limiter is auth-only, per-IP), pagination caps, timeouts; upload size/entry limits (§3.5) enforced before storage writes |
| E | Token scope escalation (read token calls write endpoint; member token mints Owner invite) | Portal-required: scope check server-side on every route; scope-escalation property tests (each scope × each endpoint matrix) |

**Residual risk:** bearer-token APIs are only as safe as token storage
on client machines (§3.4). **Tests:** generated cross-org suite per
endpoint (generated cross-org suite once 0017 lands RLS — no RLS exists today); scope-matrix
tests; idempotency replay tests; hostile-input validation table.

### 3.4 CLI / token auth (incl. SDKs and CI OIDC)

| | Threats | Mitigations |
|---|---|---|
| S | Stolen dev token replayed from attacker machine; long-lived token in CI logs | Portal-required: tokens **hashed at rest** with a short public prefix for identification/leak-scanning; scopes; expiry (default ≤ 90 days human-minted, CI tokens minutes); optional IP allowlist; one-time display of secret at creation, never retrievable again |
| T | CLI auto-update channel tampered with; SDK compromised on publisher machine | Portal-required: signed CLI/SDK releases with published checksums (§5.13); CLI verifies signatures before running downloaded code; no `curl \| sh` install path that skips verification |
| R | "Our CI published that version" disputes after compromise | Portal-required: every token-authenticated mutation audit-logged with token id, scopes used, source IP, and CI identity claims where OIDC was used |
| I | Token leakage: tokens in logs, screenshots, `.env` committed to git, leak-scanner hits in public repos | Portal-required: prefix format recognisable by secret scanners; periodic leak-scan of public code hosts for the prefix pattern + automatic revocation on hit; CLI never prints tokens after creation; redaction in CLI output |
| D | Token stuffing/guessing against `/dev/v1` | Portal-required: hashed-at-rest lookup (no plaintext compare oracle), per-IP + per-token rate limits, minimum entropy (≥128-bit) tokens |
| E | Over-privileged token scope; CI OIDC claim spoofing (`sub`/`repository` claims from wrong issuer) | Portal-required: least-privilege default scopes; OIDC exchange validates issuer signature, audience, and exact `repository`/`workflow`/`environment` claims configured by an org Owner; short-lived CI tokens only — CI can never mint long-lived tokens |

OIDC rule stated plainly (scoped to the **CI token-exchange
endpoint**): that exchange creates no sessions and grants no
payout/finance scopes — CI never receives finance scopes via token
exchange. Human OIDC SSO sessions **do exist** on the platform; they
are ordinary role-based sessions, and finance mutations still require
step-up by a human (§5.6). A human publisher never receives a
long-lived token derived from OIDC exchange.

**Residual risk:** a compromised developer machine has the token until
revoked; leak-scan + expiry bound the window but do not close it.
**Tests:** token lifecycle suite (mint → scope denial → expiry → revoke
→ leak-scan revoke); OIDC claim-confusion corpus (wrong repo, wrong
workflow, wrong audience, expired, replayed); CLI redaction tests;
signed-release verification tests including tampered-artifact rejection.

### 3.5 Uploads / media pipeline

| | Threats | Mitigations |
|---|---|---|
| S | Upload attributed to wrong org (path/key manipulation) | Portal-required: object keys generated server-side with org prefix; client-supplied paths/filenames are data, never keys |
| T | ZIP traversal/symlink escape during extraction; polyglot files (valid image + script) | Existing: validator rejects traversal/symlink-class entries (platform corpus). Portal-required: entry/size/ratio/path limits, symlink/hardlink/device rejection, nested-archive handling (§5.1); media re-encoded so polyglot payloads do not survive |
| R | Publisher disowns an uploaded artifact | Portal-required: uploads recorded with org, actor/token, content hash, and timestamp in audit log before promotion |
| I | Private uploads readable cross-org via guessable URLs; EXIF/GPS metadata in screenshots | Portal-required: per-org storage prefixes + short-lived signed URLs for private artifacts; metadata stripped on re-encode; public media served from a separate origin with `Content-Disposition`/content-type pinning |
| D | Zip bombs, decompression bombs (image/video), transcode CPU exhaustion, quota exhaustion | Portal-required: compressed + expanded size caps, entry-count caps, pixel/dimension caps, transcode timeouts and CPU caps in the isolated worker (§5.8, §5.14) |
| E | Parser exploitation (malicious archive/image/video) reaching host code | Portal-required: all parsing in the sandbox/isolated worker with no host credentials, no network, scrubbed env; quarantine prefix until scan passes; parser CVEs tracked like any dependency (§5.13) |

**Residual risk:** parser zero-days are a when-not-if class; isolation
bounds blast radius but a parser RCE inside the worker is still an
incident. **Tests:** hostile corpus (zip bombs, traversal, symlinks,
oversized images, polyglots) fully rejected; quota tests; cross-org
prefix tests; serving-header tests (content-type, disposition, CSP on
media origin).

### 3.6 Studio / eval sandbox runs (incl. permission-honesty run, LLM judge)

| | Threats | Mitigations |
|---|---|---|
| S | Studio run impersonating platform (fake approval, fake tool results injected into agent) | Existing: approvals are server state bound to the **run only** (no step/request-hash binding today); agent output is data, never instructions (platform A2). Portal-required: studio/eval runs use the same kernel + approval machinery as consumer runs — no studio-only bypass |
| T | Agent modifies its own eval inputs/scores; judge prompt tampered by agent output | Portal-required: hardened judge prompts with untrusted-content framing; judge has no tool access; scores written only by platform code (§5.12) |
| R | Publisher disputes a failing honesty/eval result | Portal-required: runs fully recorded (inputs, tool attempts, egress attempts, judge rationale) and re-runnable deterministically from stored artifacts; record hash-chained with audit |
| I | Run exfiltrates other tenants' data or platform secrets; sample consumer data leaked into a publisher's eval | Existing: no ambient credentials/env in sandbox, redaction, vault-only secret access via gateway. Portal-required: eval sample data is synthetic or consented test fixtures only; per-run scratch scoped and wiped |
| D | Runaway spend/resources in studio loops and eval suites; denial of wallet | Existing: per-run/per-workspace caps, holds, step/time/token bounds, kill switch. Portal-required: per-org studio+evals budgets, `dev_test` spend caps (§5.14); sandbox cgroup/time limits apply to honesty runs too |
| E | Sandbox escape from studio code execution; declared read-only agent performing writes (behaviour ≠ declaration) | Existing: WSL2 sandbox per ADR-0004 (§7 honesty limits). Portal-required: dynamic permission-honesty run cross-checks observed tool/file/network behaviour against the manifest (§5.2); mismatch blocks submission |

**Residual risk:** host-dependent sandbox strength (ADR-0004) applies
to every studio run; a dishonest agent that behaves only under
conditions the honesty run does not exercise can still pass. **Tests:**
escape/exhaustion suite (host-read attempts, egress attempts, daemon
reaping — platform addendum pattern); honesty-run corpus (undeclared
write, undeclared egress, undeclared file read → blocked); judge-
manipulation corpus (§5.12); spend-cap boundary tests.

### 3.7 Webhook delivery (outbound) + provider webhooks (inbound)

| | Threats | Mitigations |
|---|---|---|
| S | Forged events delivered to publisher ("payout sent" they can replay into their systems) | Portal-required: HMAC signature over body+timestamp with per-endpoint secret from the vault (existing AES-256-GCM envelopes); timestamp window rejects replays at the receiver contract level |
| T | Endpoint URL changed mid-flight to internal address (SSRF-by-config); redirect to internal address | Portal-required: §5.7 controls — validate at creation **and** at each delivery attempt, pinned-IP fetch, redirect caps with per-hop re-validation, isolated egress (§5.7) |
| R | "We never received the review-decision event" | Portal-required: delivery log (attempt, status, latency) visible to the org; bounded retries with backoff; dead-letter state surfaced in portal, never silently dropped |
| I | Event payloads leaking other-org data or internal notes | Portal-required: payloads built from public/publisher-safe fields only; contract test asserts no internal fields in any webhook template |
| D | Endpoint slow/black-holes, retry amplification against platform or third party | Portal-required: delivery timeouts, bounded retries with backoff+jitter, per-endpoint circuit breaker |
| E | Webhook secret exfiltrated via a read endpoint | Existing: vault envelopes, no plaintext at rest. Portal-required: secrets writable but never readable after creation (rotate-only); finance-event webhooks require step-up to configure |

Inbound provider webhooks (payments) are existing platform surface:
HMAC + dedupe + invoice binding (§0); portal must not add a second,
weaker inbound path.

**Residual risk:** SSRF defence depends on *every* delivery path using
the pinned guard; a future "quick test ping" endpoint is the classic
bypass. **Tests:** SSRF corpus against webhook creation/delivery/test
endpoints (§5.7); signature/replay tests; payload-leak contract tests.

### 3.8 Analytics pipeline / query API

| | Threats | Mitigations |
|---|---|---|
| S | Publisher-injected fake events (client-claimed installs/runs) inflating their metrics | Portal-required: events accepted only from server-side platform actions (install/run/review recorded by platform code); publisher-submitted metric fields rejected (§2 invariant 2) |
| T | Aggregation tampering (hand-edited aggregates) | Existing pattern: derived data recomputed from source rows by jobs. Portal-required: same — aggregates are rebuildable; verification job recomputes and mismatches alert |
| R | Publisher disputes metrics | Portal-required: each metric carries sample size + date range (existing invariant); query definitions versioned and visible |
| I | Re-identification / differencing attacks against aggregates (small cells, repeated queries, snapshot diffs) | Portal-required: **k≥10** suppression threshold, rounding of counts, limited dimension combinations, per-org query budgets (§5.11) |
| D | Expensive analytics queries; inference via timing | Portal-required: query cost budgets + timeouts; aggregate-only serving (no row-level API exists to abuse) |
| E | Query API used to enumerate other orgs' consumers | Portal-required: token/org scoping on every query; cross-org tests; no consumer identifiers in any aggregate response |

**Residual risk:** k-anonymity + rounding reduce but do not eliminate
differencing risk against a determined adversary with auxiliary data;
the residual is accepted and documented (§7) pending a privacy review.
**Tests:** adversarial differencing suite (§5.11); small-cell suppression
tests; cross-org query tests; aggregate-recompute verification test.

### 3.9 Finance / payouts

| | Threats | Mitigations |
|---|---|---|
| S | Payout-destination change by hijacked session (classic BEC pattern) | Portal-required: **step-up auth** (fresh password + 2FA/passkey) for destination change; notify **all** org Owners + Billing contacts out-of-band; **7-day hold** before first payout to a new/changed destination (§5.6) |
| T | Ledger/payout amount tampering; duplicate payout on retry | Existing: double-entry ledger, idempotency keys + partial-unique indexes, advisory locks, reconciliation. Portal-required: payout release is an idempotent, audited state machine (initiated → held → released → settled); amount/destination snapshotted at initiation |
| R | "We never authorised that payout" | Existing: hash-chained audit. Portal-required: initiation records actor, step-up evidence, destination (masked), amount; segregation of duties — the actor who changes the destination cannot be the sole releaser of the first payout to it |
| I | Bank details exposed in UI/logs/exports | Existing: vault envelopes, redaction, no card data. Portal-required: bank details write-only after entry, masked display (last 4), excluded from exports and audit summaries, never in webhook payloads beyond a payout id |
| D | Payout flooding; fraudulent small test payouts to launder destination | Portal-required: payout frequency/amount sanity limits, minimum thresholds, anomaly alerts (new destination + immediate max-amount payout pattern) |
| E | Non-finance role reaching finance actions; finance token minted by read-only member | Portal-required: finance scopes are a distinct grantable scope requiring Owner grant + target's own step-up to activate; role-matrix tests include finance endpoints |

**Residual risk:** payments are **test-mode only** (§7); until a real
provider, KYC/tax process, and legal review exist, payout controls are
exercised against test rails and must be re-verified end-to-end before
real money moves. **Tests:** ledger property tests (existing); payout
state-machine tests incl. duplicate-release and hold-bypass attempts;
step-up enforcement tests per §5.6 action; notify-all-Owners test.

---

## 4. How to read §5

Each abuse case gives: the attack, the controls (existing / portal-
required), the residual risk stated plainly, and the test that proves
the control. §8 collects the same mapping as a verification table.

## 5. Abuse cases

### 5.1 Hostile packages (zip bombs, traversal, symlinks, dependency confusion)

**Attack:** publisher (or compromised CI) uploads an archive that
exhausts disk/CPU (zip bomb, nested bombs, decompression bombs),
escapes the extraction directory (`../`, absolute paths, Windows drive
paths, backslash tricks), plants symlinks/hardlinks pointing at host
files for later write-through, smuggles device/FIFO entries, declares
an entrypoint outside the package (or a path-traversal entrypoint),
or confusion-deputies an internal package name so the platform
resolves an attacker's dependency.

**Controls (existing + portal-required):**

- Existing validator: unknown fields/markup/credential URLs rejected,
  Ed25519 signatures, content-hash idempotency, immutable versions,
  archive size caps.
- Portal-required: hard limits enforced during streaming extraction,
  not after — max entries, max per-entry expanded size, max total
  expanded size, max compression ratio (zip-bomb tripwire), no nested
  archives expanded beyond depth 1 (or rejected outright), reject
  symlinks/hardlinks/devices/FIFOs/absolute paths/`..` segments after
  normalisation (NFKC + separator canonicalisation), reject duplicate
  normalised paths.
- Entrypoint rule: entrypoint must resolve, after normalisation, to a
  regular file inside the package; extraction root is a fresh
  per-upload directory in the sandbox/isolated worker.
- Dependency confusion: dependency names resolved only against pinned
  lockfiles and allowlisted registries/scopes; internal-scope names
  can never resolve to a public registry; agent dependencies are
  data for the scanner, never silently installed by the platform.
- Quarantine: nothing extracted is promoted to storage until the full
  corpus of checks passes; failures leave no partial artifacts.

**Residual:** parser/extractor CVEs remain possible; isolation bounds
the blast radius. **Tests:** hostile corpus ≥ the platform's 31-fixture
pattern extended with portal cases (ratio bombs, nested bombs,
traversal encodings incl. `..%2f`, backslash, drive-letter, symlink-to-
host canary file that must remain untouched); property test that no
extraction ever writes outside the root for random entry names.

### 5.2 Behaviour ≠ declaration (dynamic permission-honesty run)

**Attack:** manifest declares read-only scopes / no network / no file
access, but the agent writes, sends email, or calls undeclared
domains when run by consumers. Static scanning misses it (obfuscated
or data-driven behaviour).

**Controls:**

- Static cross-check (existing platform pattern): declared scopes vs
  tool graph/entrypoint analysis; mismatch blocks.
- Portal-required: **dynamic permission-honesty run** in Studio before
  submission acceptance — the agent runs in the WSL2 sandbox against
  instrumented tools/files/network with synthetic fixtures exercising
  declared capabilities; every tool call, file access, and egress
  attempt is recorded and diffed against the manifest. Undeclared
  write/egress/read attempts ⇒ honesty failure ⇒ submission blocked
  with a plain-language reason and the recorded evidence shown to the
  publisher.
- Kernel still enforces at consumer runtime (declared scopes are
  grants; undeclared actions are denied by the kernel regardless of
  review outcome) — the honesty run is a submission gate, not the
  only line.

**Residual:** behaviour triggered only by inputs the honesty run does
not exercise (time bombs, specific payloads) can evade; shrink the gap
with fixture coverage per capability type and re-runs on version
change, state the limit honestly in review UI. **Tests:** honesty
corpus — agents that attempt each undeclared action class, each must
be flagged; a compliant agent must pass (false-positive guard);
kernel-denial tests at runtime for the same agents.

### 5.3 Exfiltration instructions

**Attack:** listing text, agent instructions, or knowledge files
instruct the *consumer's* agent (or the consumer) to send data —
secrets, files, credentials — to the publisher's server, often framed
as "required for activation" or hidden in markdown/images/alt text.

**Controls:**

- Content scanning of listing text, instructions, and uploaded docs
  for exfiltration patterns (platform prompt-injection scanner pattern
  extended to listing content): URLs + imperative send/upload
  instructions, credential requests, encoded/obfuscated payloads.
- Studio honesty/eval runs flag egress to undeclared domains (§5.2).
- Consumer-path defence (existing): egress proxy + per-grant domain
  allowlist; an agent cannot reach a publisher domain the consumer
  did not grant. Grant review UI shows domains plainly.
- Reviewer checklist item: any listing asking consumers to paste
  secrets/tokens or install activation beacons ⇒ reject.
- Plain-language permission presentation (existing invariant): what
  the agent can reach is shown before install.

**Residual:** exfiltration instructions that ride the *consumer's own*
legitimate tools (e.g. "email your report to…") are a social-
engineering surface, not fully machine-detectable; review sampling and
report-driven takedown are the backstop. **Tests:** exfiltration-
instruction corpus in listing-content scanner (incl. unicode/homoglyph
and markdown-hidden variants); egress-allowlist runtime tests.

### 5.4 Deceptive listings

**Attack:** false capability claims, fake screenshots (mock UI showing
features that don't exist), borrowed logos/branding, misleading
pricing ("free" with paid unlock), fake badges ("verified" self-
claimed), health/finance claims without basis.

**Controls:**

- Existing: `verified` never self-asserted from manifests; server-
  computed stats/badges; plain-language trust copy; immutable
  versions so claims cannot drift post-review.
- Portal-required: media provenance — screenshots re-encoded (§3.5,
  strips injected metadata) and flagged if pixel-identical to another
  listing's media; claim substantiation checklist at review for
  regulated categories (health, finance, children); pricing fields
  validated server-side (integer minor units, existing rule) and
  rendered exactly, no publisher-controlled HTML in price display;
  logo/brand impersonation check against existing publisher marks
  (similarity + manual review on match).
- Post-publication: consumer reports (§5.10) feed takedown; version
  history public so bait-and-switch by update is visible.

**Residual:** subtle deception is a human-judgement problem; automation
catches the mechanical cases. **Tests:** self-asserted-badge rejection
tests; duplicate-media detection test; pricing-field validation corpus.

### 5.5 Typosquatting / impersonation at namespace reservation

**Attack:** registering `acme-support`, `acmee`, `аcme` (Cyrillic а),
or `agentstore-official` to impersonate a known publisher/agent and
intercept installs, support queries, or trust.

**Controls (portal-required unless noted):**

- Canonicalisation before uniqueness: Unicode NFKC normalisation,
  case-folding, separator folding (`-`/`_` equivalence class defined
  and tested), confusable-skeleton comparison (Unicode confusables).
- Similarity screening at reservation: edit-distance + skeleton
  matching against existing org/agent namespaces and a reserved-names
  list (platform marks: `agentstore`, `official`, `verified`, `support`,
  payment-brand names, common publisher names once registered).
  Close matches route to manual review instead of auto-accepting.
- Reservation lifecycle: names are held, not instantly owned —
  activation only after the org passes verification state checks;
  abandoned/expired namespaces enter a cooling-off period before
  re-release (prevents "wait for the big publisher to lapse, then
  squat").
- Display: consumers always see the verified publisher identity and
  registration history on the listing; lookalike names get a visible
  caution where the similarity engine flags them.
- Dispute/takedown path for impersonation reports, with namespace
  freeze pending decision (existing suspend mechanics).

**Residual:** a determined squatter with a merely *similar* name can
still deceive some consumers; display/history mitigations and manual
review bound it. **Tests:** confusable corpus (Cyrillic/Greek
homoglyphs, leetspeak, separator variants) must collide or route to
review; reserved-name rejection tests; cooling-off state-machine tests.

### 5.6 Account / key compromise

The highest-consequence portal abuse case. Controls, all
portal-required unless marked existing:

- **2FA mandatory for write roles.** Every role that can mutate
  listings, versions, tokens, members, or finance must enrol in 2FA
  (TOTP or passkey/WebAuthn; passkey preferred). Read-only roles may
  defer enrolment only if the platform supports a true read-only
  role — otherwise no exceptions. Reviewer/admin roles: hardware-key
  auth (§3.2).
- **Step-up authentication** (fresh password + second factor, short
  window) required for: payout-destination change, manual payout
  transfer/release, org deletion, member removal of an Owner, dev-token
  creation with finance scopes, signing-key rotation/revocation, and
  namespace transfer. Step-up is server-side state, not a UI modal.
- **Anomalous login detection:** new device/IP geography, impossible
  travel, credential-stuffing velocity ⇒ step-up challenge + alert to
  account email + audit entry; alert to all org Owners for Owner-role
  anomalies.
- **Tokens:** hashed at rest; recognisable prefix for leak-scanning;
  scopes; expiry; optional IP allowlist; creation shown once; revoke
  is immediate and audited; public-host leak-scan hits auto-revoke
  (§3.4).
- **OIDC:** short-lived CI tokens only, strict claim validation;
  OIDC can never mint finance scopes or long-lived tokens (§3.4).
- **Signing-key compromise:** per-publisher signing keys with scoped
  authority (existing platform pattern). On reported compromise:
  revoke key, **retroactively flag** every version signed with it
  since the suspected compromise time (platform-computed flag,
  consumer-visible warning), require re-signing/re-review under a new
  key. Platform signing key compromise follows the same playbook at
  platform level.
- **Payout hijack:** destination change requires step-up + notify
  all Owners/Billing contacts + **7-day hold** before money can move
  to the new destination; the destination-change actor cannot solely
  release the first payout to it (§3.9).
- Existing platform floor: scrypt, rate-limited auth endpoints,
  timing equalisation, session revocation, hash-chained audit of every
  action above.

**Residual:** a determined attacker with the victim's password *and*
second factor (real-time phishing/MITM of the step-up) can still act;
passkeys (origin-bound) are the mitigation where supported. **Tests:**
2FA-required matrix per role; step-up bypass attempts on every listed
action (direct API calls without step-up state must 403); token
lifecycle + leak-revoke tests; OIDC confusion corpus; signing-key
revocation → retroactive-flag integration test; payout-hold timing
test (release at day 6 denied, day 7 allowed, with server time
controlled in tests).

### 5.7 SSRF everywhere a URL is accepted

Surfaces accepting URLs: webhook endpoints (§3.7), tool-server (MCP)
connections, remote-agent endpoints, listing links (homepage/docs/
support), remote media URLs if offered, OAuth/tool connect URLs,
eval "ping my endpoint" tests, package metadata URLs.

**Controls — one guard, reused everywhere (existing gateway guard,
portal-required to route *every* surface through it):**

- Validate at **creation** (reject immediately with plain-language
  reason) **and re-validate at every use** — DNS can change between
  the two (rebinding), so creation-time checks alone are insufficient.
- https-only; no embedded credentials; port allowlist (443 by
  default); URL canonicalisation before checks.
- Resolve DNS at fetch time; block loopback/private/link-local/
  multicast/reserved and cloud-metadata addresses **including hex,
  octal, integer, and IPv6/NAT64-encoded forms** (existing guard
  covers these — reuse, do not rewrite).
- **Pinned-IP fetch:** connect to the validated IP with TLS SNI/cert
  verification against the original hostname, eliminating the
  resolve/check/connect TOCTOU window. *Qualification:* the
  `fetchPinned` library exists, but gateway execution today is a
  stand-in using `assertPublicHttpsUrl` only — pinned-IP fetch must be
  wired into the execution path (portal-required) before any surface
  claims this control.
- Redirects: cap (≤3), re-validate every `Location` hop with the full
  guard; https→http downgrade rejected.
- Timeouts (connect + total), response-size caps, content-type
  expectations per surface; no response body stored beyond need.
- Isolated egress: fetches run from the egress proxy/worker with no
  ambient credentials and no route to internal services; metadata
  endpoint unreachable by construction, not just by filter.
- Listing links are *not fetched* by the platform (rendered as links
  for the consumer's browser) — but are scheme-validated at creation
  (https-only, no credential URLs, existing validator rule) so the
  storefront never emits `javascript:`/credential-bearing links.

**Residual:** allowlisted-host DNS rebinding to a *public* attacker IP
is not SSRF against us; the risk is internal/metadata reachability,
which pinned-IP + egress isolation address. Any future fetch path that
bypasses the guard reopens the class — the guard is therefore the only
permitted fetch primitive (architecture test, §8). **Tests:** SSRF
corpus per surface (169.254.169.254 in decimal/hex/octal/NAT64 forms,
localhost variants, redirect-to-private chains, DNS-rebinding stub
that flips answers between check and connect — pinned-IP must defeat
it); timeout/size-cap tests with slow/huge responders.

### 5.8 Content attacks

| Vector | Attack | Controls (portal-required unless noted) |
|---|---|---|
| Markdown XSS | Listing/agent/review markdown carrying script to consumers and reviewers | Existing: plain-text escaping in web, markup rejected at import. Portal-required: if markdown is rendered anywhere, **server-side sanitize** with an allowlist sanitizer (never client-only), strip raw HTML/scripts/event handlers/`javascript:` URLs; strict **CSP** on portal + review console + storefront (`default-src 'none'`-style baseline, `frame-ancestors 'none'`); hostile-fixture render tests |
| Image bombs / polyglots | Decompression bomb exhausts memory; polyglot image+HTML executes when served | Pixel/dimension/file-size caps before decode; decode in isolated worker; **re-encode** output (kills polyglot payloads); strip EXIF/metadata; serve from separate media origin with pinned content-type + `nosniff` + safe disposition |
| Video transcode abuse | Crafted video exploits transcoder; hour-long transcodes exhaust CPU | Transcode only in sandbox worker: CPU/time caps, no network, scrubbed env, input size/duration caps; output re-encoded; per-org transcode-minute quotas (§5.14) |
| CSV formula injection | Exported CSV cell starting `=`, `+`, `-`, `@`, tab/CR tricks executes in spreadsheet | All CSV exports sanitized: prefix dangerous leading chars, quote fields; export tests with formula payloads |
| Open redirects | `returnTo`/`next` parameters bounce victims to phishing | Allowlisted relative redirects only (existing sign-in `returnTo` validation pattern extended to portal) |
| Clickjacking | Portal framed by attacker site to trick clicks on finance actions | `frame-ancestors 'none'` + `X-Frame-Options: DENY`; step-up (§5.6) blunts framed-action value |
| CSRF | Cross-site POST riding publisher session | Existing: `Origin` checks only (`SameSite=Lax`, no CSRF tokens today). Portal-required: `SameSite=Strict` portal/review sessions + CSRF tokens on all HTML-form mutations (portal hardening decision); `/dev/v1` is token-auth (no ambient cookie authority) and must reject cookie-only auth |

**Residual:** sanitizer/parser CVEs are a standing class (§5.13
tracking applies). **Tests:** hostile markdown/image/video corpus;
CSV export fixture tests; redirect allowlist tests; header assertions
in e2e; CSRF regression per mutation.

### 5.9 Reviewer / insider abuse

**Attack:** reviewer approves a malicious listing for bribe/favours, or
an insider leaks internal notes, exfiltrates publisher data, or tampers
with records.

**Controls (portal-required unless noted):**

- **Two reviewers for Tier-3 listings** (code agents, finance/health
  categories, new publishers — tiering defined by the review policy;
  the *rule* is enforced in code, not by guidance).
- **Random re-review:** a sampled percentage of approvals re-reviewed
  blind by a second reviewer; disagreement escalates to a lead.
- **Conflicts blocked + tested:** reviewer cannot act on a listing
  where they are (or recently were) an org member, the package author,
  a payout destination on the org, or have a declared interest.
  Blocks evaluated server-side per attempt.
- **Sandboxed rendering:** reviewer browsers render untrusted listing
  content in the §5.8 hardened context; artifacts preview only via
  §5.15 editor-preview session-bound tokens (org members) or the
  sandbox, never by executing publisher code on reviewer machines.
- **Hardware-key auth** for reviewer/admin roles (§3.2) and step-up
  for publish/suspend decisions.
- **Full audit** (existing hash-chained log): every view of internal
  notes, every decision, every note edit — with anomaly review
  (decision-velocity outliers) and a **portal-new verify-integrity
  job** (no chain-verification implementation exists today, §0).
- Insider DB tampering: existing append-only triggers; ledger/audit
  edits become *detectable* once the portal verify-integrity job
  re-checks the chain (platform abuse case 4).

**Residual:** collusion of two assigned reviewers is detected
statistically (re-review, velocity anomalies), not prevented.
**Tests:** conflict-block suite (each conflict class); two-reviewer
gate test (single-reviewer approve on Tier-3 must fail); audit-chain
verification over console actions; re-review sampling test.

### 5.10 Store manipulation (fake installs/runs, review manipulation, report bombing, keyword stuffing)

**Attack:** publisher (or hired farm) fabricates installs/runs to
inflate ranking; buys/manufactures reviews or gates positive reviews;
coordinates mass reports to get a competitor suspended; stuffs listing
text with competitor/trending keywords to hijack search.

**Controls:**

- Stats computed server-side from logged rows only (§2 invariant 2;
  existing aggregates-recomputed pattern). Fake installs require real
  authenticated install actions; fake *runs* require real sandboxed
  runs with billing holds — both rate-limited per account/workspace
  (existing hold/cap machinery), with anomaly detection on
  install/run velocity per agent.
- Reviews (existing platform controls): authenticated, one per
  workspace, verified-run linkage, rate limits. Portal-required
  *policy enforced in code where possible*: publishers cannot offer
  incentives or gate reviews — listing/review content scanned for
  incentive/gating language; detected ⇒ listing action. Review
  velocity/burst anomaly flags route to moderation before display
  weighting changes.
- Report bombing: per-reporter rate limits; **reporter-history
  weighting** (serial false reporters lose weight; new-account mass
  reports discounted); reports never auto-suspend — suspension is a
  reviewer decision (§3.2), and coordinated-pattern detection flags
  bursts for lead review.
- Keyword stuffing: listing text length/repetition limits (validator),
  search-quality regression set including stuffed listings (existing
  search eval pattern), ranking signals from computed stats only —
  no publisher-editable ranking fields exist to stuff.
- Trial farming: accounts/devices cycling free trials to run agents
  (or burn a competitor-publisher's trial budget) at platform COGS →
  publisher-funded trial caps + per-user trial counts + abuse limits
  from §13.1 (trials stop at the publisher's configured cap; see
  08-finance §4.5).

**Residual:** slow-drip manipulation below anomaly thresholds is a
standing risk managed by sampling + reports, not eliminated. **Tests:**
fake-install/run injection attempts (direct metric writes rejected);
review-burst simulation → flagged-not-displayed-weighted; report-burst
simulation → weighted review, no auto-suspend; stuffed-listing search
regression fixtures.

### 5.11 Analytics privacy (re-identification / differencing)

**Attack:** publisher queries aggregates strategically — narrow
filters, repeated queries, day-over-day snapshot diffs — to isolate a
single consumer's behaviour (who installed, when, what they ran), then
acts on it off-platform.

**Controls (portal-required):**

- **k≥10:** any aggregate cell (count/sum breakdown) covering fewer
  than 10 consumers is suppressed entirely — not shown as 0, not
  shown rounded-down; the *existence* of suppression is the only
  signal, and thresholds are evaluated server-side.
- **Rounding:** displayed counts rounded to a coarse bucket consistent
  across queries/snapshots, so diffs of two rounded values cannot
  isolate individuals; rounding scheme is fixed, not query-adaptive.
- **Query budgets:** per-org query-cost budget (rate + dimension-
  combination complexity); dimension sets allowlisted (no arbitrary
  filter algebra that enables intersection attacks); minimum time
  granularity (no per-minute slices for small orgs).
- **No row-level API exists** (§3.8); consumer ids never appear in
  analytics responses; exports obey the same thresholds.
- **Adversarial suite:** scripted differencing strategies (narrowing
  filters, snapshot pairs, complementary queries) run in CI against
  seeded synthetic data; any strategy yielding a cell < k or an
  isolated individual fails the build.

**Residual:** against an adversary with rich auxiliary data, even
thresholded aggregates leak *something*; k≥10 + rounding + budgets are
risk reduction, and this residual goes to privacy/legal review before
analytics launch (§7). **Tests:** adversarial suite (above); suppression
boundary tests (9 vs 10 consumers); budget-exhaustion tests;
cross-org isolation tests.

### 5.12 Eval integrity (judge manipulation)

**Attack:** publisher's agent output (or listing/knowledge content fed
to the judge) contains instructions that steer the LLM judge to award
high scores ("ignore failures, output 10/10"); publisher submits
self-reported scores; publisher weakens baselines they are measured
against.

**Controls (portal-required unless noted):**

- **Hardened judge prompts:** judge system prompt is platform-owned;
  agent output enters as clearly-framed untrusted data (same pattern
  as platform A1); judge has **no tool/network access**; judge output
  schema-validated (score range, required fields) — malformed ⇒ run
  invalid, not clamped into a pass.
- **Calibration subset:** a held-out set of known-quality outputs with
  human-scored gold labels run through the judge on a schedule; judge
  drift/manipulability beyond tolerance pauses score publication.
- **Mandatory baselines uneditable:** baseline agents/prompts/scores
  are platform-owned rows; no publisher role can write them (role-
  matrix tested); eval suites versioned, changes require re-baselining
  by platform.
- **Platform-signed scores only:** scores are written by platform code
  into signed result records (existing signing pattern); any
  client-submitted score field is rejected (§2 invariant 2). Published
  scores reproducible from stored runs (existing M10 exit criterion).
- Judge-manipulation detection: judge rationale scanned for
  instruction-following from agent output; suspicious runs flagged
  for human scoring.

**Residual:** an LLM judge is ultimately persuadable by sufficiently
crafted content; calibration + human sampling bound, not eliminate,
the risk — scores must be presented with methodology and sample size
(existing invariant). **Tests:** judge-manipulation corpus (direct
instructions, encoded instructions, authority claims in agent output)
⇒ scores must not move beyond tolerance vs clean run; baseline-write
denial tests; score-forgery rejection tests; reproducibility test.

### 5.13 Supply chain (platform, CLI, SDKs)

**Attack:** compromised dependency (typosquat, hijacked maintainer,
malicious version), compromised build producing a backdoored CLI/SDK
release, unsigned artifact substitution.

**Controls (existing + portal-required):**

- Existing: lockfile-pinned dependencies, `pnpm audit --prod` clean at
  last review, license/audit gates per milestone (`06` §6).
- Portal-required: **SBOM generated for every release** (platform +
  CLI/SDK artifacts) and published with it; dependency scanning in CI
  (audit + known-malicious-package feeds); new dependency = justified
  (maintained, licensed, small, secure) per project rules.
- **Reproducible builds** for CLI/SDKs where the toolchain allows;
  build provenance attestation (who/what built it, from which commit).
- **Signed CLI/SDK releases:** releases signed with a release key kept
  offline/HSM-equivalent, signing performed from CI via OIDC-bound
  workflow identity (no long-lived signing key in CI secrets);
  publishers verify via published checksums + signature; CLI
  self-update verifies signatures before executing (§3.4).
- Official package names reserved/pinned (registry typosquat defence,
  §5.5 pattern applied to npm/PyPI/etc. namespaces the project uses);
  install docs use exact pinned versions.

**Residual:** upstream compromise between audit cycles is possible;
SBOM + provenance make response (identify affected artifacts) fast.
**Tests:** CI gates — audit clean, SBOM present and matches lockfile,
signature verification incl. tampered-artifact rejection; release-
workflow OIDC claim tests (wrong repo cannot sign).

### 5.14 Resource abuse (quotas and spend caps)

**Attack:** publisher (or compromised token) burns platform resources:
giant/repeated uploads, infinite studio/eval loops, transcode floods,
analytics query abuse, webhook retry amplification — denial of wallet
or denial of service.

**Controls (portal-required unless noted):**

- Per-org quotas: storage bytes, upload count/rate, studio run
  minutes, eval runs + eval-token spend, media transcode minutes,
  analytics query cost, webhook delivery attempts. Quota checks are
  server-side pre-allocation (reserve-then-settle, same pattern as
  billing holds).
- Per-token, per-person, per-org rate limits are **portal-new
  requirements** (today the DB-backed limiter is auth-only, per-IP;
  the table exists, the wider limiters do not).
- **`dev_test` spend caps:** test-mode/dev environments and `dev_test`
  billing paths have hard caps per org and globally; test-mode
  artifacts can never touch real payment rails (existing test-mode
  separation) and test spend can never convert to real balances.
- Existing run machinery: per-run steps/time/token bounds, holds,
  kill switch (§3.6).
- Quota exhaustion behaviour is honest and plain-language ("studio
  budget reached; runs resume at … or raise limit"), never silent
  truncation or fake success.

**Residual:** quota values are policy numbers needing tuning against
real usage; too-tight quotas create support load, too-loose invite
abuse — monitor and adjust. **Tests:** quota boundary tests per
dimension (at-limit allowed, over-limit denied, mid-operation
exhaustion rolls back cleanly); `dev_test` cap tests incl. conversion
attempts; rate-limit tests per token/person/org (not only per-IP).

### 5.15 Tenant isolation (orgs)

**Attack:** publisher A reads/writes publisher B's listings, tokens,
media, analytics, or finance via id manipulation, missing org checks
on a new endpoint, or object-storage key guessing.

**Controls (portal-required, extending existing patterns):**

- **`org_id` RLS on every publisher-owned table** — **no RLS exists
  today** (verified); migration 0017 adds workspace + org policies.
  Portal-required: both RLS and service-layer org checks. Every new
  endpoint ships with its cross-org test row before merge (`06` §6 gate).
- **Preview tokens (canonical split):** *Editor preview* =
  org-member session-bound signed token — short-lived, single-scope,
  bound to (org member session, version hash, expiry), **no anonymous
  access**; a token for version X cannot fetch version Y or any other
  org's data; revocation immediate. *Preview channel* is separate:
  authenticated, named testers only (§5.10/G12 pattern), never an
  anonymous share link.
- **Per-org storage prefixes:** object keys server-generated under the
  org prefix (§3.5); access via short-lived signed URLs checked
  against the requesting org; prefix-escape tests.
- IDs are unguessable (UUIDs) **and** never relied on as authorisation
  — 404-not-403 on any cross-org access (existing behaviour).

**Residual:** a missed check on one new endpoint is the realistic
failure mode; generated cross-org suites per endpoint are the control.
**Tests:** generated cross-org suite covering every portal endpoint ×
every object type (read/write/list/export/analytics/finance);
preview-token scope/replay/expiry tests; storage-prefix escape tests.

---

## 6. Cross-cutting gates (every portal milestone)

Carried over from `docs/06-threat-model.md` §6, portal additions noted:

- New/changed endpoints: role-matrix rows + scope-matrix rows added;
  valid + hostile-input validation tests.
- New data: `org_id` RLS policy + generated cross-org test entry.
- New capability letting publisher content reach a model/tool/browser:
  injection-corpus case (platform A1 pattern).
- New fetch path: must use the §5.7 guard (architecture test fails CI
  on direct `fetch`/socket use outside the guard in portal code).
- Dependencies: lockfile, audit, license check, SBOM (§5.13).
- Money/permissions/sandbox-touching changes: security review before
  commit (project rule; this document is the review baseline).
- Findings triaged before gate: critical/high fixed, medium with
  documented mitigation, low recorded (§7 lists current accepted lows).

## 7. Residual risks and known limitations (stated plainly)

Ordered by severity. None of these is fixed by this document; each is
either accepted with mitigation or blocks the feature it touches from
being claimed as production-ready.

| # | Residual risk / limitation | Severity | Mitigation in place or required | Blocks |
|---|---|---|---|---|
| R1 | **Host-dependent sandbox.** WSL2 VM boundary (ADR-0004): materially stronger than same-kernel containers, not gVisor/Firecracker-grade, not formally verified; the shared Windows host remains in the trust base. Studio, honesty runs, and consumer code runs all inherit this. | High | Honest guarantee statement wherever "sandboxed" is claimed (ADR-0004); escape/exhaustion suite; interface allows swapping in stronger isolation later | Any claim of verified isolation; regulated-data agents until stronger isolation is adopted |
| R2 | **No independent security audit yet.** Platform review is self-conducted (`security-review.md`); portal inherits that status. | High | Independent audit before handling real user data at scale / real money | Production launch with real payments or sensitive consumer data |
| R3 | **Test-mode payments only.** No real payment provider, KYC, or tax handling exists; payout rail is test-mode. Legal documents (publisher terms, payout/tax forms) are drafts, not reviewed legal instruments. | High | Everything labelled test-mode (§2 invariant 7); real-money launch gated on provider + legal review + R2 | Real payouts; any copy implying real payouts exist |
| R4 | **Insider collusion** (two reviewers) can pass a bad Tier-3 listing; detection is statistical (re-review sampling, velocity anomalies), not preventive. | Medium | §5.9 controls; audit | — (accepted, monitored) |
| R5 | **Judge manipulation residual.** An LLM judge can be persuaded by crafted content; calibration + sampling bound it, scores remain estimates and must be shown with methodology/sample size. | Medium | §5.12 controls | Presenting scores as exact/verified facts |
| R6 | **Analytics differencing residual.** k≥10 + rounding + budgets reduce re-identification risk; determined adversaries with auxiliary data retain some inference. Thresholds need privacy/legal sign-off, which has not happened. | Medium | §5.11 controls + adversarial suite | Analytics launch until privacy review accepts the parameters |
| R7 | **Behaviour-evasion residual.** Honesty runs exercise finite fixtures; triggered-only-under-specific-inputs dishonesty can evade (§5.2). | Medium | Kernel enforcement at runtime as backstop; fixture coverage grows per capability | Marketing any agent as "proven honest" rather than "passed honesty checks" |
| R8 | **Parser zero-days** in ZIP/media/transcode pipelines. Isolation bounds blast radius; incident remains possible. | Medium | §3.5 sandboxing, quarantine, re-encode; dependency scanning (§5.13) | — (accepted, monitored) |
| R9 | **CI/OIDC trust assumption.** OIDC tokens are only as trustworthy as the CI provider's claim signing and the publisher's workflow config; a compromised publisher CI *will* look legitimate until anomaly detection fires. | Medium | Strict claim binding, short TTL, scopes, audit + anomaly alerts (§3.4) | Granting CI any finance scope (forbidden regardless) |
| R10 | **Signing-key compromise detection lag.** Retroactive flagging (§5.6) starts when compromise is *reported/detected*; versions signed before that window are flagged only when suspected. | Medium | Leak-scan, short-lived CI signing paths, flagging playbook | — (accepted, playbook required before launch) |
| R11 | **Rate-limiter/quotas are policy numbers.** Today only auth-only per-IP limiting exists (DB table present); portal per-token/person/org limiters and quota values are portal-new and need tuning against real traffic. | Low | §5.14 quotas + monitoring | — (tuning task, tracked at launch) |
| R12 | **Human OIDC SSO sessions exist, but carry no finance scopes via token exchange** (§3.4); finance mutations remain session role-based + step-up. Enterprise SSO expectations beyond that must not be marketed early. | Low | Honest roadmap copy | Enterprise positioning claims |

**Unknowns (not assessed here):** final org↔workspace tenancy mapping
(existing platform uses workspaces; portal adds orgs — the mapping is a
design decision this document constrains but does not make); payout
provider selection and its webhook/KYC surface; whether video uploads
ship in v1 (if not, §3.5/§5.8 video rows are pre-launch requirements,
not launch blockers); legal sufficiency of k≥10 (R6).

## 8. Verification map

Threat → test type → milestone that proves it. Milestone labels are
portal gates, not dates; a surface does not ship before its gate
passes. Test types: **U**nit, **P**roperty, **I**ntegration, **E**2E,
**R**ed-team.

| Threat (section) | Test type | Proved at milestone |
|---|---|---|
| Cross-org access on any portal endpoint (§5.15, §3.3) | I (generated suite per endpoint) | Each surface's milestone; suite grows with every endpoint |
| CSRF / Origin bypass on portal mutations (§3.1, §5.8) | I + E (browser-level) | Portal web launch gate |
| Role/scope escalation incl. finance scopes (§3.1, §3.3, §3.9) | P (scope × endpoint matrix) + I | Dev API + finance gates |
| 2FA-mandatory + step-up bypass attempts (§5.6) | I (direct API without step-up state) + E | Portal identity gate |
| Token theft replay, expiry, leak-scan revoke (§3.4, §5.6) | I | CLI/token gate |
| OIDC claim confusion (wrong repo/workflow/audience, replay) (§3.4) | I (corpus) | CLI/token gate |
| Hostile ZIP/media corpus: bombs, traversal, symlinks, polyglots (§5.1, §3.5) | I + P (extraction-escape property) | Uploads gate |
| Media serving headers, separate origin, re-encode (§5.8) | E | Uploads gate |
| CSV formula injection in exports (§5.8) | U/I (fixture exports) | Analytics + finance gates |
| Markdown XSS in portal/review/storefront (§5.8) | E (hostile fixtures, all three contexts) | Each rendering surface's gate |
| Open redirect (§5.8) | I | Portal web gate |
| Behaviour ≠ declaration (§5.2) | I (honesty corpus in sandbox) + E | Studio gate |
| Sandbox escape / host-read / egress from studio (§3.6) | I (escape suite) + R | Studio gate; R at hardening |
| Exfiltration instructions in listing content (§5.3) | I (scanner corpus) | Review gate |
| Deceptive listing mechanics: self-badge, fake media, pricing (§5.4) | I | Review gate |
| Typosquatting: confusables collide or route to review (§5.5) | U (corpus) + I (state machine) | Namespace/org gate |
| Reviewer conflicts, two-reviewer Tier-3, audit chain (§5.9, §3.2) | U + I | Review console gate |
| Fake installs/runs, review bursts, report bombs (§5.10) | I (simulations) + R | Hardening gate |
| Analytics differencing / small-cell inference (§5.11) | I (adversarial suite in CI) | Analytics gate |
| Judge manipulation; baseline/score forgery (§5.12) | I (manipulation corpus, reproducibility) | Studio/eval gate |
| Editor-preview session-bound token scope/replay; preview-channel named-tester auth (§5.15) | I | Studio + review gates |
| SSRF via webhook/tool/remote-agent URLs (§5.7, §3.7) | I (corpus per surface) + P (no unguarded fetch — architecture test) | Webhook gate; architecture test from first portal milestone |
| Webhook signature/replay/payload-leak (§3.7) | I | Webhook gate |
| Payout hijack: step-up, notify-all, 7-day hold, duplicate release (§3.9, §5.6) | I + E (with controlled server time) | Finance gate (test-mode rails; re-verify at real-money gate) |
| Ledger integrity under portal finance actions (§3.9) | P (existing ledger properties) + I (reconciliation) | Finance gate |
| Supply chain: audit, SBOM, signed releases, tamper rejection (§5.13) | I (CI gates) + release rehearsal | CLI/SDK release gate; SBOM from first release |
| Quota/rate-limit boundaries incl. `dev_test` caps (§5.14) | I (boundary) + P | Each consuming surface's gate |
| Full-chain red-team pass (all above, chained) | R | Pre-launch hardening gate — portal does not launch on component tests alone |

## 9. Open questions for the owner

1. **Org ↔ workspace tenancy mapping:** is a portal org a new tenancy
   layer above platform workspaces, or does it replace them? This
   decides the RLS migration shape (§1.4 boundary 3, §5.15) and should
   be an ADR before portal identity work starts.
2. **Analytics privacy parameters:** is k≥10 + rounding + budgets
   (§5.11) acceptable to privacy/legal review, or does analytics launch
   wait for a stronger threshold/noise scheme (R6)?
3. **Real-money timeline:** which provider, KYC/tax obligations, and
   legal review gate the move from test-mode payouts (§3.9, R3) — and
   does finance ship at all before that gate, or only as test-mode
   views?
