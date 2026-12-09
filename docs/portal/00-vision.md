# Developer Portal — Vision

**Status:** Planning document. No portal code is described as implemented by this file.
**Scope of this document:** Publisher-facing Developer Portal web app, internal Review Console, CLI, TypeScript and Python SDKs, Developer API (`/dev/v1`), and the backend services behind them.
**Companion:** `docs/portal/01-requirements.md` (P-001…P-217).

## 1. Purpose and precedence

This vision defines who the Developer Portal serves, what jobs it must do well, the principles that decide trade-offs, what is in and out of scope, and how success will be measured.

It expands the completed storefront platform. `docs/00-vision.md` §5 deferred publisher-facing surfaces for that phase; this portal phase supersedes that deferral for publisher surfaces only. Storefront behaviour, the manifest specification, and ADRs 0001–0006 remain in force unless changed by a new ADR.

Operative sources, in precedence order for conflicts (after direct owner instructions and `FABLE-STANDARD.md`):

1. `docs/05-agent-package-spec.md` — manifest, package, signing, and team specification; the single source of truth for package shape.
2. `docs/00-vision.md` … `docs/09-roadmap.md`, `docs/01-requirements.md` (R-xxx), `docs/08-design-system.md` — platform requirements and design system.
3. ADRs 0001–0006 — stack, WSL2 sandbox, scope boundaries, deferred remote agents.
4. This vision and `docs/portal/01-requirements.md` — portal-specific intent and testable requirements.

Trace tags used below: `§4` scope, `§5.2` integration map, `§5.3` listing/release/snapshot model, `§5.6` money flows, `§7` entities/roles, `§8` onboarding/verification, `§9` listing editor, `§12` pipeline states, `§13` finance, `§14` analytics, `§15` reviews/support, `§16` webhooks/tokens/keys.

Note on sources: the Master Build Prompt companions referenced during planning are not present in `docs/inputs/`. In-repo docs above are the operative record. ADR-0007 written 2026-12-09 (companions absent; in-repo record adopted).

## 2. Vision statement

> A publisher can prove who they are, build and test a listing safely, submit an immutable release through a transparent review pipeline, understand its real performance and money, and respond to users — while being structurally unable to fabricate a score, a badge, a metric, or a payout. A consumer can trust that everything on the storefront listing came from the platform, not from the publisher's keyboard.

Trust is the product, on both sides. The portal is fair to publishers (clear gates, reason codes, appealable decisions, honest money) and safe for consumers (nothing reaches the storefront except through validation, scanning, signing, review, and server-computed facts).

## 3. Current state this builds on (verified, not re-audited)

| Already true on the platform | Not yet true — portal must add or integrate |
|---|---|
| pnpm TypeScript monorepo (strict), Next.js web, Fastify API, Drizzle/PostgreSQL 18 (WSL2), Zod contracts in `packages/contracts` | No publisher organizations tenant type yet — only consumer workspaces exist |
| Auth + workspaces; no organizations, no mandatory 2FA, no SSO yet | No 2FA mandate for write roles, no OIDC/SAML SSO |
| Catalog + JSON/ZIP package pipeline with Ed25519 signing (validate → scan → sign → import, idempotent) | No outbox/event pipeline; search freshness is not yet event-driven with 60s/10s targets |
| Search: FTS + trigram + pgvector; storefront API `/v1` (85 /v1 paths (87 total incl. /healthz, /readyz)) | No analytics rollups yet |
| Kernel policy/grants/approvals/kill-switch; tool gateway + vault | No KYB or tax adapters yet |
| Runtime: declarative in-process bounded; code agents in hardened WSL2 sandbox | No portal, Review Console, publisher CLI/SDKs, or `/dev/v1` API yet |
| Billing: double-entry ledger, test-mode payments only | No live payments or payouts |
| Installations/updates/trials, reviews+evals+trust score, teams, hash-chained audit | No publisher earnings statements or payout flow |

Consequence: the portal is an additive layer (new tenant type, new services, new API surface, event outbox, analytics rollups) over existing contracts and pipeline. It is not a catalog, runtime, or ledger rewrite. `§5.2, §5.3`

## 4. Personas

### 4.1 External personas

| Persona | Who they are | What they are trying to do | What makes them hesitate or fail |
|---|---|---|---|
| Solo developer | One person publishing an Agent, possibly their first listing, developing outside a company | Ship a first release, understand review feedback, see if anyone uses it | Unclear gates, opaque rejection, no test environment, money they cannot reconcile |
| Company engineering team | Several people (Owner, Admin, Developer, Analyst, Support, Billing, Read-only) in one organization | Publish as a team, delegate safely, automate releases from CI, keep secrets out of code | Over-broad tokens, no role separation, manual copy-paste releases, SSO/2FA friction without security gain |
| Finance person | Billing role (or Owner/Admin) responsible for pricing, statements, payouts | Set a price they understand, predict fees and reserves, reconcile every statement line to the ledger | Float money math, unexplained fee/COGS splits, editable balances, statements that change after issue |
| Support lead | Support role handling consumer questions, reviews, and incidents for their listings | Reply in context, triage reports, act on advisories before users are harmed | No link from a ticket to the exact release, leaking reporter identity, slow takedown of a harmful release |

### 4.2 Internal personas

| Persona | Who they are | What they are trying to do | What makes them fail |
|---|---|---|---|
| Reviewer | Internal staff role; first technical review of a submitted release | Decide approve / request changes / reject against evidence (snapshot hash, scan, evals, studio run) | Reviewing their own org, missing permission widening, public/internal notes leaking into each other |
| Senior Reviewer | Internal staff role for escalations and high-risk tiers | Overturn or confirm contested decisions, own the stricter tier for permission-widening releases | Being bypassable by a junior approval on a high-risk release |
| Trust-and-safety admin | Internal staff role for abuse, fraud, reports, suspension | Suspend or take down quickly, stop a bad actor, keep evidence | Takedown slower than search propagation, no reason codes, destroyed audit trail |
| Editor | Internal staff role for storefront presentation quality | Keep listing copy/media/taxonomy compliant and place eligible listings editorially | Being able to type a ranking, score, or badge into existence |

Internal roles (§7) are Reviewer, Senior Reviewer, Trust-and-Safety Admin, Editor. They are not publisher roles and must never be grantable by a publisher organization. Editor is retained beyond the brief's 3 internal roles as the D12 lightweight editorial-console role (listing presentation/taxonomy only, no publish rights — Editor cannot approve, publish, suspend, or decide releases).

## 5. Jobs to be done

| # | Job (publisher/internal voice) | Done looks like |
|---|---|---|
| J1 | "Onboard my organization and prove we are real." | Org created, members/roles set, agreements accepted, verification state visible with exact next step. `§8` |
| J2 | "Describe my Agent, Tool, or Team accurately in the editor." | Draft saved server-side, field errors identical in UI/API/CLI, preview identical to storefront derivation. `§9, docs/05` |
| J3 | "Test my release safely before anyone sees it." | Studio run with source `developer_test`, budgets enforced, writes/sends/spends recorded not executed. `§5.2` |
| J4 | "Submit a release and pass review without guessing." | Pipeline state visible stage by stage, permission widening flagged, decision arrives with reason codes. `§12` |
| J5 | "Know, from real data, whether people use it and what it earned." | Server-computed analytics (k-anonymity ≥10) and ledger-fed statements that reconcile to the cent (minor unit). `§13, §14` |
| J6 | "Answer users and fix problems fast." | Review responses, support inbox tied to the exact release, advisories/incidents with ack tracking. `§15` |
| J7 | "Automate releases and integrations without leaking secrets." | Scoped tokens, OIDC trusted publishing from CI, signed webhooks with retries. `§16` |
| J8 | (Internal) "Decide, suspend, and explain — with evidence." | Review Console queue, snapshot-identical evidence, separate public/internal notes, hash-chained audit. `§5.2, §12` |

## 6. Product principles

Each principle is a decision rule. Where a feature conflicts with a principle, the feature loses or requires an ADR.

| # | Principle | Meaning in practice | Violation example |
|---|---|---|---|
| 1 | Fair to publishers, safe for consumers | Same pipeline for first-party and third-party releases; clear gates, reason codes, and appeals for publishers; no consumer-facing fact without platform evidence | A "fast track" that skips scanning for a known publisher |
| 2 | Transparent by default, with reason codes | Every gate, decision, suspension, and money movement carries a stable machine-readable reason code plus a plain-language message | "Rejected." with no code, no required change, no next step |
| 3 | One source of truth per fact | Price, permissions, scores, statements, and verification state each have exactly one server-side source (contract, snapshot, ledger, eval run); UI, API, and CLI render that source and never fork it | Preview price computed differently from storefront price |
| 4 | Immutable releases, statements, and audit | A submitted/published Release snapshot, an issued statement, and an audit entry never change in place; corrections are new objects (new release, adjusting entry, new audit entry) | Editing a published version string or a past statement total |
| 5 | Least privilege + step-up authentication | Roles and scoped tokens grant the minimum; sensitive actions (payout destination, key revocation, owner transfer, token creation) require recent step-up auth; 2FA mandatory for write roles `§5.2, §7, §8` | A read-only Analyst token that can change payout bank details |
| 6 | Never fake scores, metrics, or badges | Publishers cannot type in ratings, success rates, trust scores, install counts, or verified status; all are computed server-side from stored events with sample size and date, or shown as "Not enough runs yet" / "Not provided" | An editor text field for "Success rate %" |
| 7 | Test-mode money, honestly labelled | Until a live-payment ADR says otherwise, every finance surface, API field, statement, and payout is labelled test mode; test balances are never presented as real funds `§5.6, §13` | A "Pay out $1,240" button wired to a test adapter with no label |
| 8 | Everything in the UI is also in the API and CLI | Any capability exposed in the portal must exist in `/dev/v1` and, where automatable, the CLI/SDKs, with identical contracts and error codes; UI-only features are defects | A review decision only visible in the web UI, absent from the API |
| 9 | Calm density | Dense, scannable tables and checklists (Review Console, finance, analytics) in the `docs/08-design-system.md` system; no decorative dashboards, no marketing hero in a work surface | Animated counters on an audit log |
| 10 | Privacy by design, k-anonymity ≥ 10 | Analytics never identify a workspace; breakdowns below 10 distinct workspaces are suppressed/merged and labelled; workspace IDs are pseudonymized in publisher-facing data `§14` | Exporting raw workspace IDs or a "1 workspace in Iceland" cell |
| 11 | Legal humility | Agreement and legal-adjacent texts ship as visibly marked drafts with a linked gap list until final texts are approved; the portal never claims to give legal advice or certify compliance | A "Publisher Agreement v1 (binding)" page before legal sign-off |

Supporting platform invariants carried over unchanged: agents run only inside the sandbox; permissions are deny-by-default and revocable; every agent action is logged; tenant isolation between organizations and consumer workspaces; money in integer minor units and idempotent; published versions immutable. `docs/00-vision.md §3, §5.6`

## 7. Scope

### 7.1 In scope

**Surfaces**

| Surface | Audience | Notes |
|---|---|---|
| Developer Portal web app | External (all §7 publisher roles) | Onboarding, listings, releases, studio, finance, analytics, support, settings. `§8–§16` |
| Review Console | Internal (Reviewer, Senior, T&S, Editor) | Queue, evidence view, decisions, suspension, advisories. `§12, §15` |
| CLI | External (+ internal ops parity where applicable) | Draft/release/studio/analytics/finance operations; same contracts and codes as UI/API. `§5.2` |
| TypeScript SDK + Python SDK | External developers | Typed `/dev/v1` clients; core workflows at parity, subset [DECISION-NEEDED] (see requirements P-163/P-164). |
| Docs + Help Center | External + internal | Versioned developer docs, API reference, help articles per reason code. |
| Developer API `/dev/v1` | External machines | Versioned separately from storefront `/v1`; Zod/OpenAPI contracts in `packages/contracts`. |
| Webhooks | External machines | Signed, versioned events (release/review/statement/support/advisory); at-least-once delivery. `§16` |

**Backend services** (boundaries, not a deployment topology)

| Service | Owns | Must never do |
|---|---|---|
| Publisher | Organization tenant, members/roles, verification state, agreements | Grant internal roles; assert its own verified status |
| Listing | Listing identity, draft content, editor state, preview derivation | Write catalog rows; mutate a published snapshot |
| Release (orchestrator) | Validate → scan → sign → import pipeline; lifecycle states; outbox events | Skip a stage; let the portal write catalog/search directly `§5.2` |
| Review | Queue, assignment, decisions, appeals, public/internal note separation | Leak `internalNotes`; allow conflicted reviewers |
| Analytics | Event ingestion from platform, rollups, k-anonymized publisher views/exports | Expose raw workspace IDs; compute metrics client-side `§14` |
| Finance | Fee/payable/COGS split, reserves, statements, test payouts, reconciliation | Use float money; edit issued statements; imply live funds `§5.6, §13` |
| Support | Tickets, review responses, reports intake, incidents/advisories | Reveal reporter identity to publishers |
| WebhookDelivery | Subscriptions, signing, retries/backoff, delivery log, dead-letter | Deliver unsigned or replayable events as trusted |
| Dev-API gateway | `/dev/v1` auth (session/token/OIDC), scoping, rate limits, error envelope | Trust client-supplied org/role claims |

**Listing types** — three first-class types share Listing/Release/Review machinery, with type-specific schemas and evidence:

| Type | Definition source | Runtime/evidence |
|---|---|---|
| Agent | `docs/05-agent-package-spec.md` (manifest `agent.json`, JSON/ZIP) | Declarative (bounded tool-graph) or code (WSL2 sandbox only); remote deferred per ADR-0006 |
| Tool | Versioned tool manifest [DECISION-NEEDED: schema home — see P-025] | MCP-compatible tool server mediated by the tool gateway; private servers SSRF-checked `§5.2` |
| Team | `docs/05` §6 (`team.json`: members, DAG edges, handoffs, budget/limits) | Member agents must be published; DAG/budget validation as platform standard |

**Cross-cutting in scope:** organization tenancy and SSO (OIDC, SAML [DECISION-NEEDED tier]), mandatory 2FA for write roles, scoped tokens + OIDC trusted publishing, search outbox (live ≤60s / takedown ≤10s targets), permission-widening tier flagging with storefront re-approval, studio/eval runs with source attribution and budgets, hash-chained audit. `§5.2, §8, §16`

### 7.2 Out of scope

| Out | Reason / boundary |
|---|---|
| Storefront itself, except integrations (outbox events, publisher responses, recomputed stats) | Storefront is the completed platform; portal feeds it, does not rebuild it |
| Live payments, live payouts, tax filing, KYB provider operation | Test-mode adapters only until provider ADRs and approvals exist; no KYB/tax adapters yet `§5.6, §13` |
| Native mobile apps | Web portal is responsive per `docs/08`; no iOS/Android publisher apps in this phase |
| Advertising / paid placement / sponsored ranking | Would contradict Principle 6; editorial placement is eligibility-based, never purchased scores |
| Legal advice or compliance certification | Drafts marked, gaps listed (Principle 11); portal states facts and states |
| Remote (kind-c) hosted agents | Deferred by ADR-0006; manifests requesting it fail validation |
| Executing publisher code anywhere except the sandbox/runtime | Platform invariant; portal/API processes never run package code `§5.2` |
| Portal writing catalog, grants, search index, or ledger directly | Only the Release orchestrator (catalog) and Finance service (ledger entries) write those stores, via their pipelines |
| Social features beyond reviews/support responses (feeds, follows, public comments on reviews) | Matches platform non-goals; publisher review responses only `§15` |
| A second manifest dialect for the portal | `docs/05` + `packages/contracts` are the only manifest source; divergence requires ADR |

### 7.3 Boundary rules (summary; normative detail in requirements)

1. The portal never writes catalog state. The Release orchestrator alone runs validate → scan → sign → import. `§5.2`
2. Search is updated only by outbox events emitted on catalog commit: live target ≤60s, takedown/suspend target ≤10s. `§5.2`
3. Permission widening in a release flags a stricter review tier and requires storefront re-approval per installation; it never auto-applies. `§5.2`
4. Studio/preview/eval/reviewer runs carry their source, run under budgets, and use dry-run recorders for side effects; they never pollute consumer stats. `§5.2`
5. Earnings are fed only by the double-entry ledger; statements are monthly, immutable, and test-mode labelled. `§5.6`

## 8. Success measures

Targets below are either (a) already fixed by §5.2/§5.6/§14, or (b) proposed measures whose numeric targets are [DECISION-NEEDED] and must be set before launch make claims about them. Do not report a (b) measure as met against an invented target.

| Outcome | Measure (definition) | Source of truth | Target / guardrail |
|---|---|---|---|
| Activation | % of new orgs reaching first studio run; median time signup → first test run | Portal events, audit | Target [DECISION-NEEDED]; guardrail: never optimize by skipping verification gates |
| Release quality | % submissions passing validation/scan first attempt; top blocking reason codes | Release service | Target [DECISION-NEEDED]; rising first-pass rate with flat scan catches = healthy |
| Review speed with integrity | Median + p90 submitted → decision; overturn-on-appeal rate; incidents per published release | Review service, audit | SLA [DECISION-NEEDED]; guardrail: speed target is void if overturn/incident rate rises |
| Consumer safety | Takedown propagation time (suspend → absent from search); widening releases reaching installs without re-approval | Outbox/search timestamps, kernel logs | Takedown ≤10s `§5.2`; widening auto-apply = 0, always |
| Freshness | Publish → searchable latency | Outbox → search ack | ≤60s target `§5.2`, measured p95 |
| Money integrity | Unreconciled ledger/provider/statement discrepancies open >24h; statements reproduced from ledger exactly | Finance service, reconciliation job | Open discrepancies = 0 tolerated silently; every discrepancy has a case `§13` |
| Metric honesty | Publisher-visible metric cells without sample size/date; analytics cells <10 workspaces exposed | Analytics service | Both = 0 definitions; k ≥ 10 `§14` |
| Account security | Write-role accounts without 2FA able to write; revoked tokens still accepted after propagation bound | Identity service | Both = 0; bound [DECISION-NEEDED] `§8, §16` |
| Support responsiveness | First-response and resolution times per severity; advisory acknowledgement rate | Support service | Targets [DECISION-NEEDED] `§15` |
| Parity | Portal capabilities missing from `/dev/v1` or CLI/SDK core set | Parity matrix test | Missing = 0 for core set (Principle 8) |
| Publisher outcomes | Releases per active org; 90-day publisher retention; support satisfaction (where surveyed) | Analytics (k ≥ 10) | Targets [DECISION-NEEDED]; never traded against safety rows above |

Anti-metrics (must not be used as success alone): raw listing count, approval rate, gross test-mode revenue, time-to-publish without incident/overturn rates.

## 9. Decisions embedded in this vision, and gates they imply

Embedded now (from §5.2/§5.3/§5.6/§7 facts, not open for silent redesign): org as a new tenant type distinct from consumer workspaces; 2FA mandatory for write roles; portal never writes catalog (orchestrator only); 60s/10s search targets; permission widening ⇒ stricter tier + re-approval, never auto-apply; run-source attribution with budgets and dry-run recorders; evaluation scores platform-computed only; ledger-fed earnings with test payout adapter; hash-chained audit for portal actions; k-anonymity ≥10 with pseudonymized workspace IDs.

Build-gating decisions still required (each is marked [DECISION-NEEDED] at its requirement(s) in `01-requirements.md` and needs an ADR or owner ruling before that slice is built):

1. Organization ↔ consumer-workspace mapping and the exact verification gating matrix. `§8`
2. KYB/KYC and tax provider selection; agreement texts and fee/COGS/reserve/payout schedules. `§5.6, §13`
3. SSO scope (OIDC for all vs SAML tier), OIDC trusted-publishing providers, step-up factor policy. `§8, §16`
4. Tool listing manifest schema home and private-MCP egress policy detail. `§5.2, §9`
5. Rollout semantics (staged percentages vs paused/full), review SLA and tier/appeal matrix, analytics disclosure/retention, support SLAs. `§12–§15`

If a task conflicts with §6 principles or §7.3 boundary rules, stop and escalate for an ADR rather than working around it.
