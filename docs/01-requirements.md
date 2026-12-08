# 01 — Requirements

Numbered, testable requirements. Each has acceptance criteria (AC). Traceability: `TRACEABILITY.md` maps every R-xxx to code, test and evidence. A requirement changes only via an ADR.

Status of each requirement: **Planned** until its milestone lands with evidence.

## Ranges

| Range | Domain |
|---|---|
| R-001–R-018 | Platform, identity, tenancy |
| R-019–R-036 | Catalog and package pipeline |
| R-037–R-064 | Storefront and workspace UI |
| R-065–R-074 | Search |
| R-075–R-090 | Permission and policy kernel |
| R-091–R-112 | Runtime, runs, sandbox try-it |
| R-113–R-126 | Tool gateway, vault, egress |
| R-127–R-146 | Billing and credits |
| R-147–R-162 | Reviews, evals, charts, trust |
| R-163–R-172 | Teams |
| R-173–R-188 | Workspace completeness, privacy, notifications |
| R-189–R-200 | Design system, accessibility, i18n |
| R-201–R-214 | Testing, evidence, operations |

---

## Platform, identity, tenancy

- **R-001** Sign-up with email + password creates a user and a personal workspace. AC: password hashed with Argon2id; no password or token stored in plaintext anywhere; duplicate email rejected with a generic error that does not reveal account existence at signup enumeration-sensitive points.
- **R-002** Login issues an httpOnly, Secure, SameSite session cookie with server-side session records. AC: session rotation on login and privilege change; logout invalidates server-side.
- **R-003** Passkeys (WebAuthn) can be registered and used as a login factor. AC: challenge is single-use and bound to origin; failed attempts do not leak user existence.
- **R-004** TOTP second factor can be enabled and required at login. AC: secrets stored encrypted; replay of a consumed TOTP window fails.
- **R-005** Account recovery uses single-use, time-limited, hashed tokens sent by email; without SMTP configured the UI shows an honest "email not configured" state instead of pretending to send. AC: token is hashed at rest, expires, and is single-use.
- **R-006** Session/device list shows active sessions with last-seen and allows revoking any of them. AC: revoking the current session logs it out immediately.
- **R-007** Brute-force protection: login, recovery and passkey endpoints are rate-limited per IP and per account with backoff. AC: limit tests prove lockout and the recovery path.
- **R-008** Workspaces are the tenancy boundary: personal workspace auto-created at signup; additional workspaces creatable by the owner. AC: every tenant-scoped row carries workspace_id.
- **R-009** Workspace roles: owner, admin, member, viewer. AC: an endpoint-by-role matrix test asserts allowed/denied for every mutation endpoint.
- **R-010** Postgres row-level security enforces tenancy at the database. AC: a test connects as the app role and attempts cross-tenant reads/writes on every tenant table; all denied.
- **R-011** API tokens: scoped, revocable, hashed at rest, with expiry. AC: a token's scope cannot exceed the granting member's role.
- **R-012** Every login, logout, role change, permission grant/change, approval decision, tool call and billing event is written to an append-only audit log with actor, action, target, safe input summary, result, timestamp. AC: audit rows cannot be updated or deleted by the app role (trigger/permissions test).
- **R-013** Audit chain is tamper-evident: each entry hash-chains the previous. AC: a verification job detects a mutated or removed entry.
- **R-014** All authentication cookies carry httpOnly, Secure, SameSite=Lax (Strict where compatible); responses set CSP, X-Frame-Options/frame-ancestors, nosniff, Referrer-Policy. AC: header assertions in e2e.
- **R-015** Registration, login, recovery, token issuance and WebAuthn flows are validated with Zod schemas at the boundary. AC: contract fuzzing of these endpoints returns only 4xx with stable error shapes.
- **R-016** The admin CLI authenticates as a local operator (host-level trust), records its own audit events, and exposes no network listener by default. AC: CLI actions appear in the audit log with actor `admin-cli`.
- **R-017** Time is server-authoritative; all timestamps stored as UTC. AC: a clock-skew test proves expired sessions/approvals behave correctly when the client lies about time.
- **R-018** Sensitive configuration (DB URL, model keys, payment keys, SMTP) comes only from validated environment variables; `.env.example` documents each. AC: secret-scan test fails the build if a known secret pattern appears in the repo.

## Catalog and package pipeline

- **R-019** The agent package format is specified in `05-agent-package-spec.md`: signed archive with `agent.json` manifest, entrypoint/assets, evaluation definitions, docs, signature and content hash. AC: the spec has a machine-readable JSON Schema and reference fixtures (valid + malicious).
- **R-020** Package validation rejects: malformed manifests, unknown/invalid fields, oversized archives, path traversal entries, symlink escapes, zip bombs, invalid semver, unknown runtime kinds, and schema violations. AC: a malicious-package corpus (≥20 fixtures) is fully rejected with precise error codes; validator fuzzing finds no crash.
- **R-021** Package scanning analyzes declared permissions vs requested scopes, dependency vulnerabilities, embedded secrets, and malware heuristics. AC: a package that under-declares scopes it uses fails the scan with a finding; results are stored on the version.
- **R-022** Packages are signed (Ed25519) and content-hashed; import verifies signature against trusted publisher keys. AC: tampering with any archive byte fails verification.
- **R-023** The admin import CLI (`agentstore-admin catalog import ./package`) runs exactly the validation → scanning → signing pipeline; imports are idempotent (same package re-imported = no-op, same version). AC: importing twice creates one version and reports "unchanged"; audit records both attempts.
- **R-024** Published agent versions are immutable: content cannot change after publish; a change creates a new version. AC: attempted in-place mutation fails at DB and service layer (test).
- **R-025** Version lifecycle state machine (draft → submitted → published → suspended → archived, plus changes_requested/rejected) has explicit allowed transitions only. AC: property test enumerates transitions; every disallowed transition is rejected and audited.
- **R-026** Suspend/takedown removes the version from public results immediately while preserving records and installation references (installations show "unavailable"). AC: e2e proves disappearance from catalog and honest unavailable state.
- **R-027** Agents declare categories from a controlled taxonomy; unknown categories rejected. AC: schema test.
- **R-028** Editorial content (stories, collections, guides) is authored as markdown with front matter through the admin CLI, stored in the database, and rendered as sanitized HTML. AC: no script/HTML injection possible from stored markdown (XSS tests).
- **R-029** Publisher entities exist in the model (name, bio, verification flag set only by operator action) and public read-only publisher pages render them. AC: no editing controls exist anywhere in UI; verification flag changes require CLI and are audited.
- **R-030** Catalog API is versioned under `/v1` and conforms to `docs/openapi.yaml`. AC: contract test validates responses against the spec; fuzzed invalid inputs return schema-valid errors.
- **R-031** Seed catalog: at least 10 first-party reference agents with truthful manifests, evaluation definitions and recorded sample runs. AC: listed in `09-roadmap.md` §seed; imported via the same CLI pipeline; UI labels them "First-party reference agents".
- **R-032** At least 3 teams and 12 tools/integrations exist as first-party content with original names and icons. AC: importable, browsable, exercised by e2e journeys.
- **R-033** Search index is derived from catalog state; reindex is idempotent and triggered by import/suspend. AC: a newly imported agent is searchable without manual steps.
- **R-034** Content rating, region availability and status/source/support/privacy/terms URLs are manifest fields, validated (https only, no credentials). AC: schema tests cover rejection of http, credentials-in-URL, and oversized values.
- **R-035** Prices are declared in integer minor units with ISO currency; display text is derived, never hand-written per surface. AC: pricing schema rejects floats and unknown currencies.
- **R-036** Every agent package declares model needs as capability tiers (`fast-small`, `balanced`, `deep-reasoning`), never brand names. AC: schema rejects brand-like fields.

## Storefront and workspace UI

- **R-037** Navigation: mobile (<768px) bottom tab bar — Discover, Agents, Teams, Tools, Search — with circular avatar top-right opening the Workspace sheet; ≥768px left sidebar with the same sections plus shortcuts (Added Agents, Runs, Approvals, Wishlist) and a search field. AC: e2e at 375/768/1280 shows the correct nav for each breakpoint; every control keyboard-reachable.
- **R-038** Every screen, sheet and story has a deep-linkable URL; back navigation restores scroll position. AC: e2e loads each route directly and asserts back restores scroll.
- **R-039** Large bold titles collapse into a small centered title on scroll; push/pop slide transitions on mobile, fades on desktop. AC: reduced-motion users get instant state changes with no information loss.
- **R-040** Discover renders date header, large title, and editorial card types: Agent of the Day, Team of the Week, Use-Case Guide, Collection, Behind the Agent, Safety Spotlight, New and Noteworthy — all from database content. AC: empty-DB state renders an honest empty state; every card opens its full-screen story with share and embedded live Add buttons.
- **R-041** Discover rows: Our Favorites, Now Trending, Editors' Choice, Verified by AgentStore, Free to Try. AC: "Now Trending" is computed from real add/run velocity with a documented query and shows window + sample size; insufficient data shows "Not enough runs yet".
- **R-042** Agents tab: featured hero carousel; sections (New We Love, Top Free, Top Paid, Pay-Per-Task, Highest Success Rate, Fastest, Lowest Cost Per Task, Hidden Gems) each with a See All page; Browse by Use Case (controlled taxonomy defined in `packages/contracts` at M2 — closed list; a use-case chip renders only if it matches). AC: every section's ordering is produced by a documented server-side query; no client-invented ranking; taxonomy list is versioned and tested.
- **R-043** Filter chips (Verified, Free, Pay-per-run, Subscription, Autonomous, Human-in-the-loop, Runs on device, Works offline, Voice, Browser-using, Code-executing) appear only when at least one real agent matches. AC: a chip with zero matches does not render (test with seeded data).
- **R-044** Teams tab hero "Agents that work together"; rows Popular, Starter, Enterprise-Ready, by use case; team cards show stacked member avatars, workflow summary, estimated cost per run from real history. AC: no estimate is shown before real history exists — "Not enough runs yet".
- **R-045** Team detail: interactive workflow diagram (tap node → agent page), roles, combined permission summary, sample runs, reviews; adding a team adds all member agents after one combined permission review. AC: single review covers union of member scopes; e2e journey passes.
- **R-046** Tools tab browsable by type (Integrations, Skills, Data Connectors, Browser Tools, Code Runtimes, Knowledge Packs); tool page shows what it does, permission scopes, agents using it, setup guide, reviews. AC: "Connect" starts a real OAuth or token flow; connected state is server-derived and shows Manage.
- **R-047** Search tab: pre-typing state (recent searches clearable, suggestions, trending, natural-language examples); live autocomplete grouped by Agents/Teams/Tools/Publishers/Use Cases with highlighted matches, ~250ms debounce. AC: typing tests assert debounce and grouping; empty input never fires a query.
- **R-048** Search results: segmented All/Agents/Teams/Tools; filter sheet (price model, rating, verified only, autonomy, integrations, model tier, speed, cost per task); sort by Relevance, Rating, Success Rate, Newest, Cheapest; result cards show avatar, name, tagline, stars, success-rate chip, price chip, Add button, screenshots. AC: filters/sort persist in the URL; empty state suggests alternatives.
- **R-049** Agent detail header: squircle avatar (~118px), name, tagline, publisher link, one primary action (Add/Hire/Subscribe/Open/Update/Join Waitlist), share, menu (Share, Copy Link, Compare, Add to Wishlist, Report a Problem), pricing line. AC: the primary action shown is determined server-side from installation state, price model and availability; no dead menu items.
- **R-050** Stats strip: rating+count, success rate, average task time, cost per task, autonomy meter (1–5), runs completed, model tier, languages, chart position. AC: every stat carries sample size + date or reads "Not enough runs yet"; no fabricated numbers.
- **R-051** Trust badges (Verified Publisher, Security Reviewed, Sandboxed, Open Source, Human-Approval Mode, Data Stays On Device) render only when backed by a real checkable fact. AC: badge-source mapping test — badge never renders without its fact (seed tests cover both states).
- **R-052** Preview: screenshot/video carousel with fullscreen swipeable viewer and pinch zoom. AC: media is sanitized (no script, no arbitrary origins), lazy-loaded, no layout shift.
- **R-053** Try It: real sandbox trial with three suggested prompts, custom input, visible steps (thinking, tool call, result, answer), trial counter, and a "Sandbox: no real actions taken" banner. AC: trial runs execute real agent logic against fixture data with writes/sends/spends routed to a dry-run recorder; never a pre-scripted transcript; trial limits enforced server-side per agent and per user.
- **R-054** Description with "more" expander; Capabilities and Tools sections with links to tool pages. AC: content is plain text/markdown sanitized; long text does not break layout at 320px.
- **R-055** Permissions and Data Access renders cards for Can Read, Can Write or Change, Can Send Messages, Can Spend Money (with cap), Can Execute Code, Can Browse the Web, Data Retention, Shared With Third Parties, Used to Train Models, Human Approval Required For — plus a full Permissions Details page with per-scope risk level. AC: rendering is derived directly from manifest + scan results; a mismatch fails a consistency test.
- **R-056** Benchmarks and Evals: charts for success rate vs category average, speed, cost per task, 30-day reliability; eval suite list with scores, suite version and last-evaluated date — all from real eval runs. AC: no chart renders without a stored run behind it; missing data shows "Not evaluated yet".
- **R-057** Sample Runs: 3–5 real recorded runs expandable into the full run viewer (inputs, steps, tool calls, outputs, cost, duration). AC: every displayed run id resolves to a stored run; secrets are redacted in display.
- **R-058** What's New and Version History page; Information list (publisher, category, version, runtime, compatibility, languages, content rating, region, price/plans, free trial, support, privacy, terms, status, source). AC: fields absent from the manifest render "Not provided", never invented.
- **R-059** Ratings and Reviews on detail: average, histogram, count, tap-to-rate, Write a Review modal (stars, title, body, tags), See All sortable (Most Helpful/Most Favorable/Most Critical/Most Recent), helpful votes, publisher responses, Verified Run badge. AC: aggregates recomputed deterministically from stored reviews; sort orders tested.
- **R-060** Related rows: More by this publisher, You Might Also Like, Frequently Added Together — computed from real data with documented queries; empty results hidden honestly. AC: no similarity invented without co-install/run evidence.
- **R-061** Compare: up to 3 agents side by side (rating, success rate, cost, speed, permissions, integrations, autonomy). AC: selection persists in URL; every cell sourced from the same stats as detail pages.
- **R-062** Sticky mini header with small avatar and primary action appears on agent detail scroll. AC: does not obscure content or trap focus; keyboard users unaffected.
- **R-063** Add/Hire flow: Permission Review sheet (per-scope risk badge, toggles for optional scopes, spending-cap slider, allowed domains, approval-mode selector) → tool connection (real OAuth) → paid purchase sheet (balance + re-authentication) → progress ring driven by real provisioning steps with stop → button becomes Open. AC: grants persist exactly as reviewed; provisioning steps come from actual job progress; cancel/stop leaves no half-added state.
- **R-064** Configure screen: custom instructions, knowledge files (real upload, scanning, indexing), schedule (once/hourly/daily/weekly/trigger), notifications, spending limit, allowed domains, pause/resume, remove; previously added agents show re-add cloud icon; pre-release shows Join Waitlist → On Waitlist with date. AC: schedule execution uses the durable scheduler with defined missed-run policy and time zones; upload scanning runs before indexing; pause actually stops scheduled runs.

## Search

- **R-065** Hybrid search: Postgres full-text (tsvector) + pgvector semantic + pg_trgm typo tolerance, fused by a documented ranking function. AC: unit tests cover fusion behavior; typos and Hindi queries return relevant results.
- **R-066** Autocomplete serves prefix/fuzzy suggestions ≤150ms p95 on reference hardware. AC: measured in load test, recorded as evidence.
- **R-067** Relevance is measured on a labeled set of ≥200 queries (English and Hindi) with NDCG@10 and recall tracked in a CI-runnable job. AC: the job fails on regression beyond agreed threshold; current scores recorded in evidence.
- **R-068** Synonyms and stop-word handling are configured, versioned with the index. AC: synonym tests.
- **R-069** Facets (price model, rating, verified, autonomy, integrations, model tier, speed, cost) always agree with detail-page data. AC: property test compares facet counts against direct counts on seeded data.
- **R-070** Search never returns unpublished/suspended/archived versions. AC: negative test with hidden versions.
- **R-071** Natural-language example queries in the UI are honest examples, not claims of understanding; the backend treats them as queries. AC: no UI copy promises unsupported semantics.
- **R-072** Search input is validated (length, control characters) and parameterized; no injection path through query DSL. AC: fuzzed inputs produce only 4xx or safe results.
- **R-073** Search is tenant-safe: results never leak workspace-private data (installed state, custom instructions) of other tenants. AC: cross-tenant isolation test on search responses.
- **R-074** Empty and zero-result states render suggestions instead of blank space. AC: e2e.

## Permission and policy kernel

- **R-075** Scope taxonomy implemented exactly as: `read`, `write`, `send`, `spend`, `execute`, `browse`, `data_retention`, `third_party_share`, `use_for_training`, `approval_required`. AC: schema + enum tests; unknown scopes rejected.
- **R-076** Each scope carries resource pattern, risk level (low/medium/high), human-readable justification, and always-requires-approval flag. AC: package schema validation.
- **R-077** Grants exist per workspace × agent with spending caps (integer minor units), allowed domains, and approval mode (`ask_every_time`, `ask_risky`, `autonomous`). AC: stored grants are the only input to runtime decisions — UI state is never consulted (test asserts server enforcement).
- **R-078** Policy precedence: organization > workspace > agent; deny wins over allow at every level. AC: table-driven precedence tests including contradictory combinations.
- **R-079** The policy engine is deterministic and side-effect free: same inputs → same decision. AC: property-based tests (fast-check) over random grant/request combinations; mutation testing ≥80% score on the package.
- **R-080** An agent update requesting new or broader permissions keeps the old grant frozen; the user must re-approve before the new version runs. AC: e2e — update with widened scope runs only after explicit re-approval; old version remains runnable until then.
- **R-081** Workspace kill switch stops all running agents within 5 seconds and blocks new runs while enabled. AC: timing test measures stop latency with concurrent runs; bounded and recorded.
- **R-082** Every decision (allow/deny/require-approval) is emitted with reason codes and written to the audit log. AC: audit test asserts reason code present for deny and approval paths.
- **R-083** Approval-required actions pause the run until an explicit decision (approve / edit-and-approve / deny); expiry of an approval follows policy (default: deny + terminate). AC: e2e covers approve, edit, deny, and expiry.
- **R-084** Destructive, outbound or spending actions require confirmation per policy regardless of agent-produced text. AC: prompt-injection corpus test — agent output claiming "user already approved" cannot bypass.
- **R-085** Grants are revocable at any time; revocation takes effect on the next gateway hop and stops in-flight runs' future hops within the kill-switch bound. AC: revocation e2e.
- **R-086** The kernel exposes no I/O: no network, no clock reads, no randomness. AC: architecture test (import boundary + runtime stub) proves purity.
- **R-087** Evaluation of a request never trusts client- or agent-supplied scope names; scopes derive from server-side package registration. AC: tampered request tests.
- **R-088** Permission Review UI shows exactly what the kernel will enforce (same data, same wording). AC: snapshot test comparing kernel decision summary to sheet content.
- **R-089** High-risk requests display plain-language warnings ("This agent can spend money. Review carefully."). AC: copy tests.
- **R-090** Organization-level policy can only be set by org owners; it cannot be weakened by workspace or agent settings. AC: role matrix + precedence tests.

## Runtime, runs, sandbox try-it

- **R-091** Run lifecycle state machine: `queued → starting → running ⇄ waiting_approval → completed | failed | stopped | expired`. Every transition defined, validated server-side, idempotent, audited. AC: property test over transition table; invalid transitions rejected.
- **R-092** Runs survive worker crash: resume from last checkpoint or fail cleanly and release credit holds. AC: chaos test kills the worker mid-run; either resume or clean failure with hold released (asserted in ledger).
- **R-093** Cancellation (Stop button, workspace kill switch) stops execution within a defined time bound (≤5s for kill switch; ≤2s for single run best-effort) and tests prove the bound. AC: timing evidence recorded.
- **R-094** Run events (planning, tool call, observation, draft, final) stream to the Run Console over SSE with server-sent event ids and reconnect support. AC: e2e disconnects and resumes without duplicated or lost terminal state.
- **R-095** Run steps, wall time, tokens and spend are bounded server-side per plan/agent/run; exceeding a bound terminates the run with a friendly explanation. AC: bounds enforced even when the agent/client lies (test with hostile payloads).
- **R-096** Credits are held before a run, captured at actual metered cost, remainder released — exactly once. AC: ledger property tests + double-click/duplicate-request tests.
- **R-097** Tool calls from any agent kind pass through the gateway in order: policy check → approval if required → execution → audit → metering. AC: architecture test proves no direct tool import path exists for agent code.
- **R-098** Model gateway abstracts providers; per-run budgets, retries with backoff, streaming, exact token accounting; keys only from environment. AC: with no key configured, runs show honest "model provider not configured" with setup guidance — never fabricated output.
- **R-099** Declarative agents (instructions + tool graph) execute on the platform runtime; code agents execute in the sandbox speaking the Agent Runtime Protocol; both are fully real. AC: one e2e journey per kind completes with a real model provider when a key is available; deterministic fake provider (tests only) otherwise.
- **R-100** Sandbox try-it executes real agent logic against synthetic fixture data; every write/send/spend goes to a dry-run recorder; UI states "no real actions taken". AC: recorder captures attempted side effects; nothing leaves the sandbox (egress test).
- **R-101** Trial runs are limited per agent and per user, metered, and enforced server-side. AC: bypass attempts (direct API) hit the limit.
- **R-102** Schedules: durable scheduler for once/hourly/daily/weekly/trigger with defined missed-run policy and correct time-zone handling. AC: DST and clock-skew tests; missed runs handled per policy.
- **R-103** Checkpoints are versioned and validated; resume never re-executes completed side effects (idempotency keys on tool calls). AC: duplicate-execution test.
- **R-104** Agent-to-agent calls go through the same mediated protocol as human-initiated calls (no bypass). AC: team run test asserts every hop gateway-checked.
- **R-105** Run history is filterable (status: Queued/Running/Needs Approval/Completed/Failed/Stopped, agent, date) and paginated. AC: pagination tests including empty pages.
- **R-106** Failed runs show friendly explanations with safe retry; internal errors never leak stack traces. AC: error-mapping tests.
- **R-107** Run state is consistent everywhere the agent appears (detail page, list, workspace badge) — single source of truth. AC: e2e updates one surface and asserts others.
- **R-108** The final output panel offers Copy, Export (Markdown and PDF), Rerun, and Rate this Run. AC: export contains the real output; PDF generation is server-side and tested.
- **R-109** Redaction: secrets in tool inputs/outputs are redacted before display and logs. AC: redaction tests with seeded secret patterns.
- **R-110** Worker processes are isolated per run with resource limits (CPU, memory, pid, time) and no ambient credentials. AC: sandbox resource-exhaustion test; env-inspection test shows no secrets.
- **R-111** Egress from sandbox goes only through the policy proxy; direct network is denied. AC: egress tests including private-range, metadata-endpoint and DNS-rebinding attempts all denied.
- **R-112** Run console approval dialogs genuinely pause the run until answered; answer latency does not lose state. AC: e2e pauses > expiry window test and answers-after-restart test.

## Tool gateway, vault, egress

- **R-113** OAuth (authorization-code + PKCE) connections for supported tools; tokens stored in the vault, never in DB plaintext or logs. AC: token round-trip test; log-scanning test.
- **R-114** Credential vault uses envelope encryption (data key per record, master key from environment/KMS abstraction) with key rotation support. AC: rotation test re-wraps without downtime; DB dump contains no plaintext secrets (test).
- **R-115** Egress proxy denies private ranges (RFC1918, link-local, loopback), cloud metadata endpoints (169.254.169.254), and DNS rebinding; enforces per-grant domain allowlists. AC: SSRF suite (≥15 attack cases) all denied; allowlist enforced per grant.
- **R-116** Tool servers are MCP-compatible; the gateway mediates every tool call regardless of transport. AC: protocol conformance tests against reference MCP fixtures.
- **R-117** "Connect" flows are real end-to-end against a local open-source OAuth stand-in in tests/dev. AC: e2e connect → connected state → manage → revoke.
- **R-118** Connected state shown to users is server-derived (actual token validity check), not a stored boolean. AC: expired-token test flips UI to honest disconnected state.
- **R-119** Every tool call logs actor, tool, safe input summary, result, duration, and cost impact. AC: audit test.
- **R-120** Uploads: size limits, type sniffing (not extension trust), stored outside web root, scanned before indexing (knowledge files). AC: upload attack fixtures (oversized, disguised executable, path traversal names) all rejected safely.
- **R-121** Tool outputs are treated as untrusted data: encoded on render, never executed, never interpreted as instructions by the platform. AC: prompt-injection corpus includes tool-output vectors.
- **R-122** Rate limits and quotas on tool calls per grant; abuse triggers anomaly flag. AC: quota test.
- **R-123** Credential values never enter model context unless the tool requires it, and then are redacted from transcripts where possible. AC: transcript redaction test.
- **R-124** Revoking a connection invalidates tokens and fails subsequent dependent tool calls with a clear user-facing reason. AC: e2e.
- **R-125** Webhook/callback endpoints verify signatures, reject replays, and are idempotent. AC: replay and out-of-order tests.
- **R-126** No wildcard CORS; CSRF protection on all cookie-authenticated mutations (double-submit or Origin check + SameSite). AC: cross-origin mutation test denied.

## Billing and credits

- **R-127** Double-entry ledger: every transaction is balanced (sum of entries = 0), append-only, in integer minor units with ISO currency. AC: property-based tests over random interleavings assert balance and append-only invariants.
- **R-128** No negative balance without an explicit overdraft policy (default: deny). AC: attempt to overspend rejected atomically.
- **R-129** Every ledger mutation carries an idempotency key; replaying any billing request is safe. AC: replay suite (double-click, retried webhook, network duplicate) produces exactly one effect.
- **R-130** Credits: hold → capture at metered cost → release remainder, atomically per run. AC: ledger reconciliation job proves agreement between holds/captures/usage; run failure releases holds (chaos test).
- **R-131** Plans and subscriptions (Free, Pay-per-run, Pro, Team, Plus) with included runs/credits, renewal dates, cancellation and plan changes. AC: proration/renewal tests with fake clock; cancellation stops renewal without deleting history.
- **R-132** Invoices/receipts generated from ledger state with integer math. AC: golden tests for tax-free and percentage-tax fixtures; totals always reconcile.
- **R-133** Payment provider abstraction with a test-mode adapter; real keys optional via environment. AC: without keys, purchase UI shows honest "payments not configured" state; with test keys, full flow works in provider sandbox.
- **R-134** Spending caps per agent/workspace are enforced before and during runs (hard cap → run stops with explanation). AC: cap-crossing test mid-run.
- **R-135** Reconciliation job compares ledger vs provider events vs usage daily; discrepancies raise an alert and are recorded. AC: seeded discrepancy is detected and reported.
- **R-136** Webhooks are signature-verified, replay-protected, out-of-order-tolerant, idempotent. AC: webhook attack suite.
- **R-137** Redemption codes: single-use, expiring, auditable. AC: double-redeem rejected atomically.
- **R-138** Payment method handling uses provider hosted fields/pages; raw card data never touches our systems. AC: architecture review + no card-number patterns in code/logs (scan).
- **R-139** Refunds and adjustments are ledger entries with reason codes, never edits to history. AC: audit test.
- **R-140** Credit balance shown to users is computed from the ledger, cached reads never diverge. AC: reconciliation assertion in e2e.
- **R-141** Usage and Billing UI: credits per day and per agent, invoices, spending limits — all from real ledger/metering data. AC: seeded ledger renders matching numbers.
- **R-142** Prices displayed include currency and unit ("$0.05 per task"), derived from integer amounts; no floating-point money math anywhere. AC: grep-level lint rule + unit tests on formatting.
- **R-143** Free trial runs are metered like any run and bounded by manifest trial count. AC: limit test.
- **R-144** Plus subscription gates Plus-included agents correctly (entitlement checked server-side). AC: entitlement matrix test.
- **R-145** All billing endpoints require authentication + CSRF + rate limit. AC: endpoint-by-role matrix.
- **R-146** Money display is locale-aware (Hindi/English, locale numbering) while storage stays integer minor units. AC: formatting tests per locale.

## Reviews, evals, charts, trust

- **R-147** One editable review per workspace per agent; editing replaces (keeps history count correct). AC: uniqueness constraint + service test.
- **R-148** "Verified Run" badge only if the author's workspace has a completed non-sandbox run of that agent. AC: badge logic test covering sandbox-only, failed-run and real-run cases.
- **R-149** Aggregates (average, histogram, count) recomputed deterministically by a documented job/query from stored reviews. AC: recomputation is idempotent; concurrent review write + recompute stays consistent.
- **R-150** Review rate limits and spam/abuse detection; flagged reviews hidden pending review with user notification. AC: limit tests; abuse fixtures flagged.
- **R-151** Helpful votes: one vote per workspace per review, changeable. AC: constraint test.
- **R-152** Evaluation harness really runs catalog agents against evaluation suites and stores results with suite version, methodology, date and raw runs. AC: published score is reproducible from stored runs (harness test reruns and matches within tolerance).
- **R-153** Published scores without real runs are impossible: score fields derive from eval-run aggregation queries only. AC: schema has no free-floating score column writable by app code (test).
- **R-154** Leaderboards show methodology notes and rank-change indicators computed from stored history. AC: rank changes derived from snapshots, not invented.
- **R-155** "Not enough runs yet" with sample size is shown wherever data is insufficient; thresholds documented per metric. AC: threshold table tested at boundaries (n-1, n, n+1).
- **R-156** Success rate, speed, cost metrics include sample size and date everywhere they appear. AC: component test asserts presence of both.
- **R-157** Trending computed from real add/run velocity over a documented window with minimum sample. AC: query test with seeded events.
- **R-158** Report a Problem flows create real reports visible to operators via CLI. AC: report appears in `agentstore-admin reports list` with details; user gets a receipt.
- **R-159** Takedown/suspend actions are CLI-only, audited, and reflected in storefront within one request. AC: e2e with CLI action + storefront assertion.
- **R-160** Trust score (publisher page) is a documented, computed function of real signals; methodology published. AC: recomputation test; no hand-set values.
- **R-161** Charts never render fabricated series; missing data states are explicit. AC: visual + unit tests with empty datasets.
- **R-162** All numbers are locale-formatted (EN/HI) with consistent rounding rules. AC: formatting tests.

## Teams

- **R-163** A team is a DAG of agents with typed handoffs. AC: schema validation; cycle detection rejects cyclic definitions at import.
- **R-164** Team add flow: one combined permission review (union of member scopes, deduplicated, clearly grouped) → all members added. AC: e2e journey; grant set equals union (test).
- **R-165** Shared budget across team run; per-node spend tracked and bounded. AC: budget-exceeded test stops the run with explanation.
- **R-166** Runaway fan-out bounded (max nodes, max depth, max wall time) — impossible by construction. AC: property test attempts to construct exceeding DAG; rejected.
- **R-167** Per-node traces visible in run viewer; node states aggregate to team run state. AC: e2e asserts aggregation rules (any failed required node → failed; optional → degraded).
- **R-168** Typed handoffs validate payload shape between nodes. AC: schema tests incl. malformed handoff rejection.
- **R-169** Team cost per run estimate computed from real history only. AC: "Not enough runs yet" before history.
- **R-170** Team workflows are deep-linkable and render an interactive diagram with tap-to-agent. AC: e2e navigation.
- **R-171** Team runs obey each member's grants AND the team budget — the stricter wins. AC: precedence tests.
- **R-172** Team removal/archive preserves run history. AC: history still renders after removal.

## Workspace completeness, privacy, notifications

- **R-173** Workspace sheet: profile, plan badge, credit balance + Add Credits, Notifications, My Agents (All/Active/Paused + search), Runs, Pending Approvals (count badge), Connected Tools, Subscriptions, Usage and Billing, Redeem Code, Payment Methods, Team Members, Audit Log, Privacy and Data, Country/Region, Sign Out, Available Updates (Update All, Review New Permissions), Stop All Agents. AC: every entry opens a working screen; no dead links (e2e crawl).
- **R-174** Members management: invite, roles, removal; invitations expire. AC: role matrix enforced; removed member loses access immediately.
- **R-175** Audit log UI: filters (actor, action, date, target) and CSV/JSON export. AC: export matches filtered view exactly; cross-tenant data impossible.
- **R-176** Data export: complete export of user data (profile, installs, runs, reviews, audit) as structured files. AC: export completeness test against seeded DB.
- **R-177** Account deletion: full deletion with documented retention exceptions (ledger rows retained for financial audit, anonymized). AC: post-deletion tests prove no personal data remains queryable; ledger still balances.
- **R-178** Run history deletion available per user choice, with confirmation of consequences. AC: deletion removes runs + derived stats recompute accordingly.
- **R-179** Notifications: in-app + email (SMTP adapter) + webhooks; outbox-based reliable delivery, deduplication, preferences. AC: outbox crash-recovery test; preference respected; dedupe test.
- **R-180** Update management: versioned agents, workspace-pinned versions, staged rollout support, rollback. AC: permission-widening updates never auto-apply (R-080); rollback restores prior version cleanly.
- **R-181** Available Updates with Update All and mandatory "Review New Permissions" step. AC: update-all blocked until widened scopes reviewed.
- **R-182** Settings: dark mode (system auto-detect), language (EN/HI), default approval mode, auto-update toggle, notification preferences, reduced motion. AC: persisted per user; effective immediately.
- **R-183** Keyboard shortcuts: `/` focuses search, Esc closes sheets, Cmd/Ctrl+K command palette. AC: keyboard-only e2e journey.
- **R-184** Offline behavior: honest offline banner, no false success states, queued actions fail loudly. AC: network-loss e2e shows banner; failed saves surface errors.
- **R-185** 404 and error pages are helpful with navigation back; no stack traces. AC: e2e.
- **R-186** Toasts and empty states follow design-system copy rules (no fake urgency, no confirmshaming). AC: copy review checklist.
- **R-187** Content-rating gate blocks mature agents behind explicit acknowledgment. AC: gate enforced server-side for add, not only hidden in UI.
- **R-188** High-risk warning banners ("This agent can spend money. Review carefully.") shown before add for high-risk scopes. AC: banner derived from scan results.

## Design system, accessibility, i18n

- **R-189** Design tokens per `08-design-system.md`: system blue (#007AFF light / #0A84FF dark), gray scale, green/orange/red semantics, SF-style system font stack (-apple-system, BlinkMacSystemFont, system-ui, …; no webfont files shipped — SF Pro is not redistributed), monospace for logs, 34px large titles, translucent blurred bars, squircle avatars (22.37% radius, generated gradient + glyph art), 20px card radius, 12–16px sheet radius, 0.5px hairlines, pill primary buttons, spring motion (stiffness ~300, damping ~30), press-scale 0.96, skeleton loaders for every async surface. AC: tokens defined once (CSS variables + TS constants); components consume tokens only (lint rule).
- **R-190** Light and dark mode with toggle and system auto-detect; contrast meets WCAG AA in both. AC: automated contrast checks in both themes.
- **R-191** Every async surface has a skeleton loader; no layout shift from loading to loaded. AC: CLS budget ≤0.1 measured.
- **R-192** WCAG 2.2 AA: semantic HTML, correct ARIA, focus management in sheets/modals, full keyboard operation, live regions for streaming output, prefers-reduced-motion honored, 44px touch targets, usable at 200% zoom. AC: axe checks on every screen/state pass; scripted keyboard-only journeys pass; screen-reader walkthrough notes recorded for main journeys.
- **R-193** All strings externalized; for strings shipped by a milestone, English and Hindi are both complete at that milestone's exit gate (progressive completeness; M12 confirms the whole app). AC: missing-key test fails CI; both locales render all screens in e2e spot checks.
- **R-194** Locale-aware dates, numbers and currency; no text baked into images; layout ready for RTL. AC: locale formatting tests; RTL smoke test with mirrored layout.
- **R-195** Responsive 320–1920px on real device profiles; no horizontal scroll. AC: e2e viewport matrix (320/375/768/1280/1920).
- **R-196** Original artwork only: generated gradient/glyph avatars and original icons; no third-party logos. AC: asset inventory with licenses; visual review gate.
- **R-197** Motion never hides essential information; reduced-motion removes non-essential animation. AC: reduced-motion e2e.
- **R-198** Component gallery shows every component in every state with automated a11y checks and visual snapshots. AC: gallery route exists and is covered by axe + snapshot tests.
- **R-199** Visual regression snapshots for every screen in light/dark × mobile/desktop. AC: snapshot suite runs in CI job definition; diffs reviewed.
- **R-200** Performance budgets: LCP ≤2.5s, INP ≤200ms (mid-tier mobile profile), CLS ≤0.1, initial JS ≤200KB gzipped per route. AC: budget check runs against build output and fails on breach.

## Testing, evidence, operations

- **R-201** Test layers: unit (many), integration (real Postgres, object store, queue — no mocks of the seam; see ADR-0003: no Redis), contract (OpenAPI), e2e (Playwright, Chromium/Firefox/WebKit, mobile+desktop), visual, a11y, security, performance (k6), resilience, migration, backup/restore. AC: each layer runs by documented command; results recorded in evidence folders.
- **R-202** Coverage floors: ≥90% line / ≥85% branch on kernel packages (policy, ledger, run state machine, vault, package validator), ≥80% elsewhere. AC: coverage gate fails the build below floor.
- **R-203** Property-based tests (fast-check) for ledger, run state machine, permission evaluation, search query parsing, idempotency. AC: seed recorded; failures reproducible from seed.
- **R-204** Mutation testing (Stryker) on kernel packages ≥80% score. AC: mutation report in evidence; below-threshold fails gate.
- **R-205** Integration tests never mock the database or queue — they run against real services (WSL-hosted; see ADR-0003). AC: test harness provisions/verifies services; documented single command.
- **R-206** E2E journeys (§10.2 of the build brief) each have a Playwright test against a freshly started full stack. AC: journey list tracked in `07-test-strategy.md`; all green at milestone gates.
- **R-207** Security tests in CI-runnable form: prompt-injection corpus (≥30 cases), endpoint×role authorization matrix, cross-tenant isolation attempts, SSRF/egress suite, sandbox escape/resource tests, secret-redaction checks, package-validator fuzzing. AC: all pass; failures block merge.
- **R-208** Resilience tests: kill worker mid-run, drop DB connection, provider timeout/429/malformed stream, webhook replay/out-of-order, double-clicked submits, clock skew, full disk, network partition. AC: each test states expected behavior and proves it.
- **R-209** Load tests (k6) with budgets: reads p95 ≤200ms, search p95 ≤150ms @200rps, run-start p95 ≤3s; soak ≥4h under mixed load watching memory/connections/queue depth. AC: reports in evidence.
- **R-210** Every test run saves a report; every milestone has `docs/evidence/<milestone>/` with summaries, coverage, mutation scores, screenshots, traces, load output, written analysis. AC: folder exists at gate review; missing evidence = milestone not done.
- **R-211** Test doubles allowed only in tests, never imported by product code; each listed in test strategy; at least one e2e suite per milestone runs against a real model provider when a key is available. AC: import-boundary lint + documented list.
- **R-212** If a bug is found: failing test first, then fix, then ledger entry. AC: regression test exists for every fixed bug (traceability row).
- **R-213** Lint, format, typecheck clean with zero new warnings at every gate; every commit on main keeps the build green. AC: CI job definition enforces; local pre-commit hooks.
- **R-214** Backup and restore drill: restore into a clean environment and verify integrity (ledger balance, row counts, hash chain). AC: runbook step executed and recorded in evidence at M13.
