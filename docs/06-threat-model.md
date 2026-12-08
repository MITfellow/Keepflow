# 06 — Threat model

Scope: everything in `02-architecture.md`. Method: STRIDE per component + agent-specific abuse cases. Every control maps to a requirement; every mapped control has (or will have) a test — enforced via `TRACEABILITY.md`.

## 1. Assets worth protecting

| Asset | Why it matters |
|---|---|
| User credentials, sessions, passkeys, TOTP secrets | account takeover |
| Vault credentials (OAuth tokens, API keys) | third-party impersonation, data access |
| Ledger / financial records | money, audit obligation |
| Model/payment provider keys | cost theft, fraud |
| Workspace data (runs, inputs, outputs, files) | privacy, tenant trust |
| Audit log integrity | accountability; tamper = loss of trust |
| Package supply chain (what agents run) | arbitrary code execution on behalf of users |
| Platform availability & compute | runaway spend, denial of service |
| Reputation signals (ratings, success rates) | marketplace integrity |

## 2. Trust boundaries (recap)

1. Internet → API (all input hostile).
2. Browser session → server (CSRF, origin).
3. Tenant ↔ tenant (service layer + RLS, tested per table).
4. Agent process ↔ platform (ARP is the only channel; agent output is data, never instructions).
5. Sandbox ↔ network (egress proxy only; deny by default).
6. Operator CLI ↔ host (local trust, fully audited, no listener).
7. Third parties: payment/webhook/OAuth/model providers (signatures, replay defense, schema validation, timeouts).

## 3. STRIDE per component

| Component | S | T | R | I | D | E → controls |
|---|---|---|---|---|---|---|
| Auth & sessions | Spoofing: password/`passkey` theft → Argon2id, WebAuthn, TOTP, session rotation, hashed tokens, rate limits + lockout (R-001..R-007) | | Repudiation: login events audited (R-012) | | | |
| API/BFF | Spoofing: forged identity → server-resolved identity, no trusted client ids | Tampering: mass-assignment → strict Zod, unknown fields rejected | | Information disclosure: error envelope, no stack traces, 404-not-403 on cross-tenant | DoS: body limits, rate limits, pagination caps | Elevation: role matrix tests (R-009) |
| Catalog & packages | Spoofing: unsigned/malicious packages → signature + trust store (R-022) | Tampering: published versions immutable (R-024) | | Disclosure: scan findings internal notes not public | DoS: archive limits, zip-bomb defense (R-020) | Elevation: path traversal/symlink rejected; scan blocks (R-020/21) |
| Search | | Injection: parameterized SQL, query DSL bounded (R-072) | | Disclosure: tenant-safe results (R-073) | DoS: bounded queries, timeouts | |
| Permission kernel | Spoofing: forged scopes → server-side derivation (R-087) | Tampering: UI-only enforcement → runtime enforcement (R-077) | | | | Elevation: deny-by-default, precedence, purity (R-076..R-079) |
| Runs & sandbox | Spoofing: agent impersonation → run-scoped handshake | Tampering: ARP frames validated; bounds server-side (R-095) | Repudiation: every step audited | Disclosure: redaction (R-109), no ambient secrets (R-110) | DoS: cgroups/time/pid limits, spend caps (R-095/134) | Escape: WSL2 boundary, no direct net (R-111, ADR-0004) |
| Tool gateway & vault | Spoofing: forged tool responses → treated as untrusted data (R-121) | Tampering: parameterized calls, schema-checked | | Disclosure: envelope encryption, no secrets in logs/context (R-113/114/123) | DoS: quotas (R-122) | SSRF: egress proxy, private/metadata/DNS defense (R-115) |
| Approvals | Spoofing: forged approval → authenticated decide endpoint + audit | Tampering: approval bound to run+step+request hash | Repudiation: decision audited with actor | | Expiry → default deny (R-083) | Elevation: approval cannot widen beyond manifest scopes |
| Billing | Spoofing: forged webhooks → signature verify (R-136) | Tampering: append-only ledger (R-127) | Repudiation: idempotency + audit | Disclosure: no card data (R-138) | DoS/abuse: rate limits, anomaly detection | Elevation: caps enforced server-side (R-134) |
| Reviews & stats | Spoofing: fake reviews → auth + rate limits (R-150) | Tampering: aggregates recomputed from rows (R-149) | Verified-run linkage (R-148) | | Spam → abuse detection | Inflation: vote uniqueness (R-151) |
| Notifications | | Forged deep links → server-generated URLs only | | Token leakage in links → hashed single-use | Storm → dedupe + preferences (R-179) | |
| Audit log | | Tamper → hash chain + verification job (R-013) | Repudiation: append-only, INSERT-only grants | Internal notes never in exports of other tenants | | |
| Admin CLI | Local spoofing → host trust documented; every action audited (R-016) | | Operator actions non-repudiable | Secrets never printed | | No listener by default |
| Web UI | XSS from agent/user content → sanitized markdown, no `innerHTML` of untrusted, CSP (R-192/014) | Clickjacking → frame-ancestors | | PII in URLs avoided; referrer policy | | Open redirect → allowlisted redirects only |

## 4. Agent-specific threats and abuse cases

| # | Threat | Attack | Control (tested by) |
|---|---|---|---|
| A1 | **Prompt injection** | Malicious page/file/tool output instructs agent to exfiltrate or act | Tool/web content injected as *data* with untrusted framing; instruction hierarchy; **prompt-injection corpus (≥30 cases) in CI** (R-207); policy checks independent of model output (R-084) |
| A2 | **Confused deputy** | Agent claims "the user approved X" in its output | Approvals are server state bound to run+step+request hash; agent text is never an approval (R-084, corpus case) |
| A3 | **Data exfiltration** | Agent sends secrets to attacker domain via tool/web | Egress proxy + per-grant domain allowlist + secret redaction before model/tool context where possible (R-115/123); deny-by-default egress |
| A4 | **Runaway spend** | Loop of model/tool calls burning money | Per-run/per-workspace caps, step/time/token bounds, hold-before-run, kill switch, anomaly detection (R-095/096/134/081) |
| A5 | **Sandbox escape** | Agent code breaks out to host | WSL2 VM boundary, non-root, cgroups, no ambient credentials, no direct net; dedicated escape tests (R-110/111); honest limitation statement (ADR-0004) |
| A6 | **Tool poisoning / scope under-declaration** | Package requests `read` but does `write` | Scan cross-checks declared scopes vs tool graph/entrypoint static analysis; block on mismatch (R-021) |
| A7 | **Supply chain** | Tampered package, dependency CVE, embedded malware | Signature + hash + dependency scan + secrets scan + malware heuristics (R-021/022); SBOM for platform deps |
| A8 | **Approval fatigue / social engineering** | Agent requests many trivial approvals until user auto-approves | Grouped review, risk badges, plain-language justifications, rate anomaly warning (R-089) |
| A9 | **Cross-tenant prompt/data leak** | Workspace A's data reaches agent in B | RLS + workspace-scoped run context + isolation tests per endpoint (R-010/073) |
| A10 | **Runaway fan-out (teams)** | DAG explosion / self-calling agents | DAG validation, max nodes/depth/time, budget, agent-to-agent through same gateway (R-163/166/104) |
| A11 | **Replay/reuse** | Replayed webhook, approval, passkey assertion | Single-use challenges/assertions, signature + replay cache, idempotency keys (R-125/129/003) |
| A12 | **Rating manipulation** | Self-reviews, vote rings, review spam | One review per workspace, verified-run linkage, rate limits, abuse detection, operator triage (R-147/150) |
| A13 | **Stored XSS via content** | Agent description/story/review carrying script | Markdown sanitizer, strict CSP, render tests with hostile fixtures (R-014/028) |
| A14 | **Denial of wallet** | Attacker triggers expensive runs/exports | Auth + rate limits + caps + holds; anomaly flags (R-095/134) |
| A15 | **Clock/JSON edge attacks** | Skewed expiry, huge ints, unicode confusables | Server-authoritative time, integer money bounds, unicode normalization + control-char rejection in validation |

## 5. Abuse cases (narrative)

1. **Malicious package import** — operator imports a package with traversal entries and a lying manifest: validator rejects with codes; nothing is written; audit records the attempt.
2. **Hostile "agent" in try-it** — trial agent attempts `tool_call` to an ungranted scope during a *trial*: policy denies before execution; recorder logs the attempt; UI shows denial honestly.
3. **Stolen session cookie** — attacker uses a leaked cookie: SameSite + origin checks limit CSRF; device list lets the victim revoke; rotation limits replay window.
4. **Insider ledger edit** — someone with DB access tries to UPDATE an entry: append-only triggers reject; hash-chain verification job reports the anomaly (or detects deletion).
5. **Webhook flood/replay** — provider replays events: signature + replay cache + idempotency keys → zero duplicate effects; rate limit sheds load.
6. **Kill switch under load** — 50 concurrent runs when the user flips the kill switch: all stop within 5s (timing test), holds released, state consistent.

## 6. Security gates (every milestone)

- New/changed endpoints: role-matrix test row added; validation tests (valid + hostile inputs).
- New data: RLS policy + generated cross-tenant test entry.
- New agent capability: injection-corpus case if content reaches a model/tool.
- Dependencies: lockfile, audit, license check, SBOM generated (M13 full run).
- Findings triaged before gate: critical/high fixed, medium with documented mitigation, low recorded.

## 7. Explicit non-claims (honesty)

- WSL2 isolation is a **VM boundary**, not gVisor/Firecracker-grade microVM isolation; it materially limits container-escape class attacks but is not formally verified (ADR-0004).
- Model-output correctness is not a security control; no prompt-level control is relied upon as the *sole* mitigation for A1–A4.
- This threat model is reviewed at each milestone red-team pass and amended via ADR when architecture changes.
