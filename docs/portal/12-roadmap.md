# 12 — Developer Portal roadmap (D0–D13)

Status: planning checkpoint **CP1**. Rewritten 2026-12-09 to the Master Build
Prompt §20 milestone definitions, replacing the earlier portal-native D-mapping.
Written against the verified repo state at `main` 0da6ac2 (2026-12-09
exploration; see the dependency map at the end of this file). Platform
milestones M0–M14 are the prerequisite track (`docs/09-roadmap.md`,
`PROGRESS.md`). This file sequences the portal track D0–D13 on top of them.

## CP1 hostile-review gate (explicit)

This rewrite follows hostile reviews **H1–H3 of 2026-12-09** of the earlier
draft of this file. Findings addressed here: the old D-numbering diverged from
brief §20; stale app/API naming contradicted canonical naming; the outbox
was sequenced in D12 while
the release orchestrator (D3/D6) is what needs it; and reviewer access was
left as an admin-flag shortcut instead of an SSO + hardware-key entry gate.
ADR-0007–0010 record the reconciliations from those reviews (numbering and
filenames to be reconciled by the owner at merge; see "Open conflicts" note in
the handoff for this rewrite). **CP1 is not exitable** until the hostile-review
findings below are either fixed in this file or recorded as accepted
divergences with reasons — this rewrite is the fix attempt, subject to a fresh
hostile read.

## Conventions

- **Status labels for platform prerequisites:** `Done`, `Partial`, `Missing`
  — each with a file reference, verified by reading the repo, not by memory.
- **Canonical naming (applies everywhere):** `apps/developer` (public portal)
  and `apps/review` (internal-only Review Console) — there is no other portal
  app name. Portal/CLI/SDK API prefix is `/dev/v1`. The contract package is
  the existing `packages/contracts`, **adopted** as the contract package
  (brief §7.4 of `02-architecture.md`: no rename, additive `/dev/v1` schemas).
  The developer CLI lives at `packages/cli`. Scenario numbering is brief
  §19.2 **G1–G14** as defined in `10-test-strategy.md` §7 — G-numbers only, in
  the milestone summary and in every milestone's Scenarios field.
- **Vertical slice rule:** every D-milestone ships backend + `/dev/v1` API +
  portal UI + CLI surface (where a CLI action exists) + tests together. No
  milestone is "backend only" or "UI only". A slice that cannot reach a real
  backend behind a missing prerequisite ships behind an explicit
  adapter/contract (see "Build-as-contract" below) — never a fake system.
- **Scenario G-glossary (brief §19.2 / `10-test-strategy.md` §7):** G1 golden
  path incl. payout · G2 changes-requested loop · G3 permission-widening
  re-approval · G4 guardrail pause · G5 revoke/takedown · G6 strike/appeal ·
  G7 pricing · G8 money failures · G9 support shared run (consent) · G10 CI
  OIDC trusted publishing · G11 keys/roles/SSO matrix · G12 preview channel ·
  G13 outbound webhooks · G14 data-deletion request. A milestone "lands" a
  scenario only when the full scenario passes end to end; otherwise it is
  listed as a *segment* contribution, so no checkpoint claims a scenario early.
- **Checkpoints:** CP1 after planning docs (this file, hostile-review gate
  above) · CP2 after D0 (storefront screenshots identical; shells running) ·
  CP3 after D3 (first real package through the whole pipeline) · CP4 after D6
  (publish → review → live golden path, G1 segment).
- **Evidence rules:** every milestone names its `Evidence:` artefact set
  (test suites, screenshots at 375/768/1280, logs, reconciliation reports)
  before it is coded. Claims are labelled **Verified** (ran it), **Inferred**
  (follows from code/docs read), or **Unknown** (not checked). "Not run" is
  written explicitly when a gate was not executed. Screenshot baselines are
  byte-comparable, not eyeballed. No milestone exit is claimed on a subset
  run dressed as a full run.

## Milestone summary

| ID | Name | Needs (platform) | Scenarios | Exit gate |
|---|---|---|---|---|
| D0 | Foundations | M0 | — (baseline for G1–G14) | Storefront screenshots identical; `apps/developer` + `apps/review` shells running. **CP2** |
| D1 | Publisher identity | M1 | G11 (roles/SSO matrix); G1 segment (signup → org) | Role matrix + tenant-isolation suites pass |
| D2 | Agents and listings | M2, M3 | G1 segment (create agent) | Listing Preview == published rendering; draft isolation proven |
| D3 | Releases and pipeline | M2, M5 | G1/G2 segments (pipeline only) | Real package passes whole pipeline; malicious corpus rejected. **CP3** |
| D4 | Studio and playground | M5, M6, M7 | G3 segment (scope linter) | Playground runs on real runtime with dry-run recorders; managed signing packages a release |
| D5 | Evaluations | M7 + M10 harness | G1 segment (platform-only scores on storefront) | Mandatory suites run platform-side; scores reach storefront, never publisher-editable |
| D6 | Review and rollout | D3–D5, M4, M7 | G2, G3, G4, G5, G6; G1 segment (publish→review→live) | Golden path publish→review→live. **CP4** |
| D7 | CLI, SDKs, CI | D3, M7 | G10; G11 segment (tokens); G3 segment (CLI publish) | CLI/SDK publish end to end; OIDC trusted publishing proven, misuse rejected |
| D8 | Monetization | D2, M8 | G7; G1 segment (approved pricing live) | Pricing editor + price-change rules live on storefront |
| D9 | Finance | D8, M8 | G8; G1 remainder (payout + reconciliation); G7 segment | Test-adapter payouts reconcile clean; money-failure suite green |
| D10 | Analytics and observability | M3, M7, M8 | G1 segment (metric equality) | Metric-equality tests pass (portal == storefront == ledger) |
| D11 | Engagement | M10, D6 | G9, G13; G14 segment (intake) | Shared-run consent, support inbox, webhooks proven |
| D12 | Preview channels, Tools, Teams, editorial | M9, M11, D6 | G12 | Invite-only preview channel works; preview metrics excluded from public stats |
| D13 | Hardening and release candidate | all above | G1–G14 re-run (fresh clone) | Security review, load/soak/chaos, a11y audit, final audit report, honest limitations |

**Sequencing fix (load-bearing):** the transactional **outbox lands in D3/D6**
inside the release-orchestrator transactions (publish/suspend events written
atomically with the transition), **not** in D12. D10 analytics consumes outbox
events; D11 webhooks/notifications and search indexing consume the same
stream. **Reviewer SSO + hardware key is a D6 entry gate** — `apps/review`
cannot take its first live decision until every reviewer session proves
SSO/OIDC identity plus a hardware-key (WebAuthn/FIDO2) enrollment claim,
checked server-side on every `/dev/v1` review call. There is no admin-flag
shortcut around it (see `02-architecture.md` §7.2).

---

## D0 — Foundations

**Goal:** Extract `packages/ui` and adopt `packages/contracts` as the contract
package with **unchanged storefront baselines**; scaffold the `apps/developer`
and `apps/review` shells; shared table/form/editor/diff/status components in
Storybook; CI green (see corrected CI evidence in the dependency map).

**Scope**
- Extract `packages/ui` from `apps/web/src/components/{ui,patterns,shell,domain}`
  (48 files) in tranches — tokens first, then primitives, then patterns —
  with `apps/web` re-export shims during migration (the same trick already
  used for `packages/contracts`). Portal-facing components built here:
  table, form, editor host, diff, and status primitives.
- Adopt `packages/contracts` as the contract package per `02-architecture.md`
  §7.4 (brief wording `packages/contract` maps 1:1 to this existing package;
  no directory rename, no import churn). Record the adoption ADR.
- Scaffold `apps/developer` (public) and `apps/review` (internal-only shell:
  no public ingress, route guard placeholder that fails closed) sharing
  `packages/ui`. Storybook pages for every extracted component.
- Freeze the API boundary: all portal mutations are versioned HTTP under
  `/dev/v1/*`; the operator admin CLI keeps working and is refactored later
  (D7) into a `/dev/v1` client without changing pipeline semantics.
- CI: extend `.github/workflows/ci.yml` honestly — it already runs web
  `verify` + API typecheck/test + Storybook build (verified; header comment
  claiming activation-pending is stale, the `MITfellow/Keepflow` remote
  exists). Add portal typecheck/test/build and the OpenAPI no-diff gate
  when the shells exist; do not claim API lint, DB-backed tests, or e2e in
  CI until they actually run there.

**Needs (platform)**
- M0 foundations — **Done**. Evidence: `pnpm-workspace.yaml` (`apps/*`,
  `packages/*`), root `package.json` (`pnpm@10.20.0`, Node `22.x`, `verify`
  script), `.github/workflows/ci.yml` (see CI correction above).
- M3 storefront — **Done** (real-mode hybrid client). Evidence: `PROGRESS.md`
  M3 entry; `apps/web/src/lib/api/client.ts`. This is the baseline that must
  not move a pixel.

**Entry:** CP1 hostile-review gate (this file accepted).
**Exit:** storefront screenshots identical at 375/768/1280 before/after
extraction; both shells running locally; Storybook builds the extracted
components. **Checkpoint: CP2 after D0.**
**Scenarios:** none landed; baseline screenshots cover the current flows
behind G1–G14 so later milestones can prove no regression.
**Evidence:** D0 screenshot set (identical) + component inventory +
`packages/ui` consumption proof (both apps build) + shell boot logs.

## D1 — Publisher identity

**Goal:** `/join`, organizations, two-factor, roles, invitations, SSO, domain
verification, agreements, org audit log, and a settings skeleton — the tenancy
and auth primitives every later milestone assumes.

**Scope**
- New `organizations` + `organization_memberships` tables; `org_id` on
  portal-owned rows (today `publishers` has no owner at all — see dependency
  map). `workspaces.organization_id` nullable → backfilled → NOT NULL, per
  `02-architecture.md` §8.1a; one-way-door ADR before any backfill.
- Row-level security: Postgres RLS policies keyed on org for portal tables,
  app-level checks kept as defense-in-depth; cross-tenant suite generated per
  table (the M1 exit criteria met app-level only today).
- Two-factor enrollment (TOTP + recovery codes; WebAuthn passkeys are
  delivered with reviewer-grade ceremonies in D6/D11 surfaces — see D6 entry
  gate), password hashing stays scrypt (`apps/api/src/auth.ts`); the original
  "Argon2id" roadmap wording is a recorded divergence, not silently changed.
- SSO: OIDC authorization-code + PKCE via `/dev/v1/auth/oidc/*`, JIT org
  membership mapping to roles; domain verification (DNS TXT) binds an IdP
  domain to an org; agreements (publisher terms acceptance, versioned,
  timestamped) gate first publish; org audit log writes from day one
  (hash-chained `audit_events`, org-scoped read at `/dev/v1/audit`).
- API tokens v1 (hashed at rest, scoped, revocable, last-used tracked) —
  full CLI/token surface lands in D7; D1 proves mint/revoke server-side.
- `/join` flow + settings skeleton in `apps/developer` (org switcher,
  members, tokens, security pages); remove the fake passkey button from web
  sign-in (recorded defect: `apps/web/src/app/sign-in/page.tsx:53-58` calls
  password login — `PROGRESS.md` review list).

**Needs (platform)**
- M1 identity — **Partial**. Done: scrypt + opaque hashed sessions,
  signup/login/logout/`/v1/me`, workspaces/members/invites, hash-chained
  audit (`apps/api/src/auth.ts`, `apps/api/src/db/schema.ts:60-83`, migration
  `0001_sessions_invites.sql`). Missing: organizations/`org_id`, RLS, TOTP,
  passkeys, API tokens, SSO (no matches in `apps/api/src`; planned-only in
  `docs/03-data-model.md`, `docs/04-api.md:33`).
- M0/migrations — **Done**: drizzle migrations `0000`–`0016` in
  `apps/api/drizzle/`; fresh-DB apply proven (M14).

**Entry:** D0 exit; org-tenancy ADR drafted (one-way door, highest scrutiny).
**Exit:** role matrix + tenant-isolation suites pass (every `/dev/v1`
identity endpoint × every role, allow and deny both asserted; cross-org id
returns 404 with no existence leak); TOTP recovery test green; SSO JIT
lands a user with default role and no accidental ownership.
**Scenarios:** G11 (keys/roles/SSO matrix — lands here; key-rotation half
completed in D7); G1 segment (signup → org created).
**Evidence:** migration up/down, authorization-matrix results, tenant-
isolation suite, TOTP recovery test, local test-IdP transcript.

## D2 — Agents and listings

**Goal:** Create wizard, namespaces, listing editor with autosave, media
pipeline, localization, validation engine, and Listing Preview — a publisher
can author a listing that is provably isolated as a draft and renders
identically as a preview and once published.

**Scope**
- Agent creation wizard + namespaces (stable unique slug per org-scoped
  namespace) over the existing catalog domain; immutable version strings
  preserved (`agent_versions` unique agent+version).
- Listing editor: autosave with server-side conflict semantics (same
  agent+version+content-hash no-op; different hash on same version → 409);
  editor host component from `packages/ui` (form↔JSON two-way binding for
  common fields; raw-JSON diagnostics mapped from validator codes).
- Media pipeline: logo/asset upload through the resumable protocol built in
  D3's pipeline groundwork (bounded by the existing archive limits); no
  public rendering until publish.
- Localization fields (name/summary/description per locale, fallback rules
  recorded in contracts, never silently machine-filled).
- Validation engine surface: `/dev/v1` draft CRUD invoking the existing
  strict validator verbatim (stable error codes are the contract; split-brain
  risk mitigated by adopting `packages/contracts` — validator codes enter
  the contract package at D3, see Risks).
- Listing Preview: signed, expiring (≤15 min), revocable preview tokens
  rendering the **real storefront detail components** against draft data
  (`02-architecture.md` §8.10c). Preview data never reaches search or the
  published snapshot; a token never grants install/run.

**Needs (platform)**
- M2 catalog/packages — **Done** as CLI pipeline: strict validator +
  31-fixture malicious corpus, Ed25519 signing, lifecycle state machine,
  idempotent import, admin CLI (`apps/api/src/cli/admin.ts`); fixtures
  `apps/api/fixtures/packages/*.json`. **Partial** for portal: no HTTP
  mutation routes exist today; manifest schema is `AgentDetailSchema` in
  `packages/contracts/src/index.ts:107+` while validation logic sits in
  `apps/api/src/catalog/validate.ts`. HTTP package mutations — **Missing**.
- M3 storefront — **Done**: real components exist to render previews with;
  preview must reuse them, not re-implement them.

**Entry:** D1 exit (orgs + roles live).
**Exit:** preview == published rendering (same component tree, byte-compared
screenshots draft-preview vs post-publish at 375/768/1280); draft isolation
proven (draft invisible to public reads, search, other orgs, and preview
tokens of other listings — negative tests); autosave conflict suite green.
**Scenarios:** G1 segment (create agent → draft listing). No review yet, so
G1 is not landed by D2.
**Evidence:** preview/published screenshot pairs, isolation negative-test
suite, autosave conflict tests, editor diagnostics parity test
(UI codes == API codes).

## D3 — Releases and pipeline

**Goal:** Resumable uploads, validating/scanning/signing + keys, the release
orchestrator, and a release page with `StatusTimeline` + SSE — one real
package passes the whole pipeline (**CP3**). The transactional outbox lands
here (see sequencing fix).

**Scope**
- Resumable upload protocol (session → parts → complete, per-org quotas)
  feeding the existing ZIP parser: ≤50 MiB compressed, ≤200 MiB
  uncompressed, ≤2,000 entries, ratio ≤100:1, path/traversal/reserved-name
  rules (`apps/api/src/catalog/archive.ts`, `fflate`, `agent_files`
  migration `0014`). Portal uploads get their own path beside the 1 MiB
  JSON body limit; CLI import path unchanged until D7.
- Release orchestrator (`/dev/v1/releases*`): the **only** write path into
  catalog tables. Validate → scan → sign → store → lifecycle transition →
  snapshot projection → **outbox event**, in one DB transaction where
  atomic. Idempotency-Key required; duplicate (agent, version, hash) is a
  no-op 200; same version/different hash → 409; validation failure writes
  nothing except an audit row recording the attempt. Portal and CLI never
  hold catalog DB credentials.
- Signing + keys: publisher-held Ed25519 keys or managed-KMS signing behind
  a `SigningService` interface (portal 05 §signature + ADR-0008 win;
  **erratum 2026-12-09:** earlier "server-custodied" wording superseded —
  the platform never custodies publisher private keys from env/server
  config); canonical-JSON format from
  M2 is preserved so D7 trusted publishing can swap the trust root without
  changing signature format. Reuse, don't rewrite:
  `catalog/{validate,canonical,signing,lifecycle,service}.ts`. Validator
  diagnostic codes move into `packages/contracts` with the contract ADR.
- Release page in `apps/developer`: `StatusTimeline` component (from
  `packages/ui`) driven by a per-release SSE stream generalizing the
  runs-only pattern (`routes/runs.ts:302` `reply.hijack`): org-scoped
  topics, token auth, heartbeat + Last-Event-ID replay.
- Outbox v1: Postgres outbox table + relay (DECIDED per 02 §9 / ADR-0008;
  pg-boss rejected unless revisited by ADR; at-least-once + idempotent
  consumers via `event_id`).
  Events emitted from D3: release validated/scanned/signed/stored; the
  publish/suspend pair arrives with D6 transitions. Search indexing and
  notifications are consumers, never in-request side-effects claimed durable.

**Needs (platform)**
- M2 validator/scanner/signer — **Done** (see D2). ZIP parser — **Done**.
  Resumable upload protocol — **Missing** (in-memory `unzipSync` import
  only; `FileDropzone.tsx` is a presentational shell). HTTP mutations —
  **Missing** until this milestone.
- M5 kernel grants — **Done** (`kernel/{policy,service,injection}.ts`,
  migration `0005_grants.sql`); reused later for install-time permissions.
- M7 SSE — **Partial**: runs streaming exists; generic per-release SSE does
  not. Outbox/event pipeline — **Missing** (no table/worker; notifications
  are direct inserts today). This milestone builds it.

**Entry:** D2 exit; contracts-extraction ADR drafted; outbox ADR drafted.
**Exit:** **CP3** — a real fixture package travels portal UI → `/dev/v1` →
resumable upload → validator → scanner → signer → orchestrator → stored
draft, with the release page streaming each step; malicious-corpus cases
rejected over HTTP with stable codes; interrupted-upload resume test green;
kill-relay-mid-release test shows no lost/duplicated outbox event after
restart; double-submit idempotent.
**Scenarios:** G1/G2 pipeline segments only (no review or publish yet — full
scenarios land at D6).
**Evidence:** end-to-end run log, corpus-over-HTTP suite, signed release
record, resume + relay-chaos tests, StatusTimeline screenshots.

## D4 — Studio and playground

**Goal:** Declarative authoring, tools, a scope linter, and a playground on
the real runtime with dry-run recorders, traces, snapshots, and packaging
with managed signing — publishers can build and trial an agent before it
ever becomes a release.

**Scope**
- Studio authoring surface in `apps/developer` for declarative agents
  (sources today are declarative+code only, per dependency map M7): tools
  registration with scope declarations consumed from `packages/contracts`.
- Scope linter: cross-checks declared permissions against the tool graph
  (threat-model A6 class checks); widening diffs are named semantically so
  D6 can force the stricter review tier and consumer re-approval (G3).
- Playground on the real runtime: runs carry a `run.source` (`02` §8.5a)
  distinguishing publisher dry-runs from consumer installs; dry-run mode
  uses recorders (existing trial machinery: no real tool/model calls,
  recorded outcomes, free/test-credit only); live-test mode is opt-in per
  org + per run with cost confirmation and kill-switch checks at enqueue
  and every hop. Traces and snapshots persist per playground run and are
  visible only to the owning org.
- Packaging: studio output assembles into a release candidate submitted
  through D3's orchestrator (managed signing — the publisher never holds
  signing keys); SSRF-checked private tool endpoints via the existing
  egress guard before any endpoint is stored usable (`02` §8.6a).

**Needs (platform)**
- M5 kernel policy/grants — **Done**. M6 gateway/vault/egress — **Done**
  (`gateway/{registry,service,vault,egress,redact}.ts`, migration `0006`;
  stand-in provider honest, recorded as such). M7 runtime — **Done\***
  (`runtime/{service,provider,sandbox,lifecycle}.ts`, migration `0007`;
  sandbox WSL2 env-gated, tests skip without WSL2; provider
  fake/OpenAI-compatible — playground evidence must state which provider
  ran).

**Entry:** D3 exit (orchestrator + outbox live).
**Exit:** a studio-authored agent packages (managed signing), trials in the
playground on the real runtime, and produces a dry-run trace/snapshot;
scope linter catches a deliberately widened permission in a fixture (diff
names it); dry-run recorder proves zero real tool calls; live-test without
opt-in is denied, with opt-in charged to the correct budget account.
**Scenarios:** G3 segment (linter detection — re-approval enforcement is
D6); playground segments of G1 consumers' later runs are *not* claimed.
**Evidence:** playground trace/snapshot artefacts, linter fixture suite,
budget-account ledger checks, kill-switch test.

## D5 — Evaluations

**Goal:** Suite builder, graders, runs, baselines, mandatory suites, and
platform-only scores flowing to the storefront — evaluation is a platform
act, never a publisher-editable claim.

**Scope**
- Suite builder + graders in `apps/developer` (authoring), but suite
  *execution* is platform-run only: publishers see their scores and
  methodology; they cannot run, edit, or cherry-pick suites (`02` §8.7).
- Runs execute dry-run through the runtime (M7) against submitted/published
  versions; results store suite version + reproducibility note. Flaky
  suites (non-deterministic provider) are flagged `reproducibility: flaky`
  and excluded from badges until a re-run passes.
- Baselines: per-agent score history with regression flagging; mandatory
  suites gate D6 review tiers (a version without a mandatory pass cannot
  auto-advance).
- Storefront scores/badges derive **only** from eval records + run-derived
  stats with sample size and date (`02` §8.9b); missing data renders "Not
  evaluated yet", never a fabricated score. Client-supplied badge fields
  are rejected at the `/dev/v1` boundary (strict Zod).

**Needs (platform)**
- M7 runtime — **Done\*** (same caveat as D4: sandbox WSL2 env-gated;
  provider honesty required in evidence).
- M10 harness — **Done** for the existing harness (`evals/service.ts`,
  reviews/trust stats, migration `0010`); mandatory-suite gating, suite
  builder UI, and storefront score projection are portal work in this
  milestone. Trust derivation rules (null below 10 samples) already exist.

**Entry:** D4 exit (playground runs + runtime sources live); D3 exit.
**Exit:** mandatory suite runs platform-side on a submitted version and its
score appears on the storefront detail page with sample size/date; a
publisher-side attempt to edit a score or suite via `/dev/v1` is rejected
(negative test); flaky-suite exclusion proven; baseline regression flags a
deliberately degraded fixture.
**Scenarios:** G1 segment (storefront score rendering). Evals gate G2/G3
outcomes at D6 but land no scenario here.
**Evidence:** eval run records, storefront score screenshots, negative
tests (score tampering), flakiness-flag fixture results.

## D6 — Review and rollout

**Goal:** Review Console, tiering, decisions, messaging, appeals, strikes,
scheduling, staged rollout with guardrails, rollback, revoke, takedown, and
search targets — the publish→review→live golden path (**CP4**).

**Scope**
- `apps/review` (internal-only, no public ingress): submission queue,
  scan/eval evidence, approve / changes-requested / reject / suspend,
  reports triage. **Entry gate (non-negotiable):** reviewer SSO/OIDC +
  hardware-key enrollment, enforced server-side (`requireReviewer`) on
  every `/dev/v1` review call per `02` §7.2. The earlier admin-flag
  shortcut (`users.role=admin` alone) is explicitly rejected here.
- Tiering: standard vs senior tier; permission-widening (detected in D4)
  forces senior tier + consumer re-approval before existing installs run
  the new version. Decisions write `Review` rows (public message +
  private internal notes kept separate). Messaging threads publisher↔
  reviewer on the decision record; `changes_requested` revisions are new
  versions (no silent reset of reviewed content).
- Appeals + strikes: strike issuance with plain-language reason,
  notification via outbox consumers, appeal submission, reviewer-visible
  appeal queue, separation-of-duties configurable by ADR (asserted either
  way in tests). Every step audit-logged.
- Scheduling + staged rollout: scheduled publish windows, percentage
  rollout with guardrails (error-rate/spend tripwires auto-pause the
  rollout and the agent — G4), rollback to the prior published version,
  revoke (≤30 s installability removal) and takedown (≤10 s public
  removal; snapshot flips in the same transaction — `02` §8.2b/§8.3).
- Search targets: outbox events `version.published/suspended/archived`
  drive the indexer (live ≤60 s, takedown fast-path ≤10 s, idempotent
  consumers keyed by `event_id`). Suspended agents disappear from public
  reads immediately (existing service rule); installs pinned to a yanked
  version surface "unavailable" honestly.

**Needs (platform)**
- D3–D5 — orchestrator, outbox, playground, evals (this track). M4 search +
  pgvector — **Done** (migration `0013` vector 384 + HNSW;
  `search/{embedding,service}.ts`; NDCG 0.824 / recall@10 0.938 evidence
  `docs/evidence/m4-search-eval.json`). M7 runtime/trials — **Done\***.
- M2 lifecycle + signing — **Done** (`draft→submitted→published⇄suspended
  →archived`, immutable published content). A dedicated moderator queue UI
  — **Missing** until `apps/review` ships here; reviewer SSO/hardware key
  — **Missing** until the D6 entry gate is built (D1 provisions SSO for
  publishers; reviewer-grade hardware-key enrollment completes here).

**Entry:** D3, D4, D5 exits; reviewer SSO + hardware-key gate demonstrated
against the local test IdP (no console decision before this passes).
**Exit:** **CP4** — golden-path e2e: publisher submits → reviewer requests
changes → publisher ships v2 as a new version → approve → publish →
staged rollout → agent live and searchable (≤60 s, timed) in the real-mode
storefront → consumer installs. Permission-widening variant forces senior
tier + re-approval (G3); guardrail trips and pauses (G4); revoke/takedown
meet their time bounds (G5); strike→notice→appeal→decision audit-complete
(G6). Negative cases: publisher self-publish denied, tampered revision
denied, double-publish idempotent, reviewer without hardware key denied.
**Scenarios:** G2 (changes loop), G3 (widening re-approval), G4 (guardrail
pause), G5 (revoke/takedown), G6 (strike/appeal) landed; G1 segment
(publish→review→live — analytics-equality and payout halves land at
D9/D10, so G1 as a whole is **not** claimed at CP4).
**Evidence:** golden-path Playwright run + before/after storefront
screenshots, transition-matrix tests, timed search/revoke/takedown
measurements, hardware-key denial transcript.

## D7 — CLI, SDKs, CI

**Goal:** CLI, both SDKs, tokens, OIDC trusted publishing, provenance, docs
skeleton, and an error catalog — publishers publish from their own
machines and CI without long-lived secrets.

**Scope**
- `packages/cli` (`agentstore` bin): `validate`, `pack`, `submit`,
  `status`, preview link, `test` — a thin `/dev/v1` client with scoped
  API-token auth (D1 tokens). The operator admin CLI
  (`apps/api/src/cli/admin.ts`) is refactored to call `/dev/v1` as an
  operator client and stays a separate trust level; it is not merged into
  `packages/cli`.
- Both SDKs: `packages/sdk-ts` (typed `/dev/v1` + `/v1` client generated
  against `packages/contracts`) and the Python SDK (JSON Schema from
  contracts → codegen or checked-in mirror with a contract test).
- Tokens: create/rotate/revoke audited; server derives org from the token
  (client-supplied ids ignored); key rotation boundary asserted exactly.
- OIDC trusted publishing: CI presents an OIDC ID token; API exchanges it
  for a ≤10 min scoped token bound to a per-org `{repo, ref, workflow}`
  allowlist (`POST /dev/v1/auth/oidc-exchange`); provenance (workflow,
  commit, run id) attaches to the published version and shows in
  `apps/review`. JWKS verification behind an adapter (one reviewed
  identity dependency, ADR).
- Docs skeleton (portal docs routes mirroring `docs/portal/`) + error
  catalog generated from the contracts' stable codes (no hand-maintained
  second list).

**Needs (platform)**
- D3 pipeline APIs (orchestrator as the only write path) and M7 runtime
  (playground `test` command targets). Developer CLI/SDK — **Missing**
  (operator admin CLI only; workspace is `apps/{api,web,docs,marketing}` +
  `packages/contracts`). API tokens — **Missing** until D1. OIDC
  verification — **Missing** (no OIDC/JWKS code or deps in
  `apps/api/package.json`). Ed25519 signing — **Done** (content
  attestation reused; trust root now also CI-federated).

**Entry:** D3 exit (pipeline) + D1 exit (tokens); M7 runtime for `test`.
**Exit:** CLI and both SDKs publish a fixture package end to end;
simulated-CI OIDC exchange publishes with provenance recorded and is
rejected on wrong audience/issuer/subject or expired token; token
revocation stops CLI within one request; rotation boundary exact; no
secret ever printed or logged (redaction test).
**Scenarios:** G10 (CI trusted publishing) landed; G11 segment (key
rotation completes the matrix); G3 segment (CLI-submitted widening still
forces re-approval at D6).
**Evidence:** CLI/SDK transcripts, OIDC negative-test suite, token-scope
matrix results, provenance record screenshot in `apps/review`.

## D8 — Monetization

**Goal:** Pricing editor, plans, offers, promo codes, price changes, margin
calculator, and storefront plan integration — price is set by the publisher,
approved at review, and shown before commitment everywhere.

**Scope**
- Pricing editor in `apps/developer` over the existing manifest pricing
  (`PricingSchema`, `packages/contracts/src/index.ts:25-33`; pricing model,
  display text, integer minor units, ISO currency): plans, offers, and
  promo codes as `/dev/v1` resources with server-computed effective price.
- Price changes are new versions requiring re-review (immutable published
  versions); notice periods + grandfathering for existing subscribers are
  enforced server-side, not by UI copy. Trial caps enforced at run time
  with plain-language 403s.
- Margin calculator (publisher-facing estimate from contracts pricing +
  platform fee schedule; labelled estimate, never a settlement figure).
- Storefront plan integration: same derivation function renders price on
  `apps/web` and in Listing Preview (D2) — preview == published includes
  the price block.

**Needs (platform)**
- D2 listings (pricing fields, preview) and M8 billing — **Partial**:
  double-entry ledger, holds/capture/release, invoices, HMAC webhooks with
  replay dedupe, reconcile endpoint — **Done**
  (`apps/api/src/billing/{ledger,service,plans,provider}.ts`, migrations
  `0008`, `0015/0016` idempotency fixes). Real payment provider —
  **Missing** (test-mode only, by design, `provider.ts:4-9`). Pricing
  editor/plans/offers/promo surface — **Missing** until this milestone.

**Entry:** D2 exit; legal drafts opened for paid listings (terms gate real
settlement at D9, not this editor).
**Exit:** paid agent publishes with approved pricing; a price change with
notice period grandfathers existing subscribers (property-tested) and
shows the new price on the storefront before commitment; promo redemption
idempotent under replay; trial-exhausted run returns plain-language 403.
**Scenarios:** G7 (pricing) landed; G1 segment (approved pricing live —
payout half still pending at D9).
**Evidence:** grandfathering property tests, promo replay suite,
storefront price screenshots pre/post change.

## D9 — Finance

**Goal:** Earnings, statements, payouts (test adapter), KYB/tax adapters,
disputes, refund actions, reserve, reconciliation, and fraud holds — money
plumbing that is ledger-accurate and provider-honest.

**Scope**
- Publisher payable computed server-side from capture/refund ledger rows
  (integer minor units, idempotent keys); monthly statements are immutable
  documents, idempotent per (org, period); amendment attempts rejected and
  audited.
- Payouts behind a `PayoutProvider` interface with a labelled **test-mode
  adapter** mirroring `billing/provider.ts`'s pattern: test payouts post
  balanced ledger entries and are visibly labelled; they never settle
  against the real ledger and no UI may claim settled real money.
- KYB/tax adapters as interfaces + `not_configured` states (verification
  state machine, tax-form status); no provider selected without
  owner/legal approval (ADR). Fraud holds + reserve rules gate payout
  release; disputes/refunds post correct reversal entries.
- Reconciliation job over portal-driven money movement; imbalance halts
  payouts and alerts — payable shows "reconciliation pending", never a
  guessed number.

**Needs (platform)**
- D8 pricing surface + M8 billing **Partial** (ledger/webhooks/reconcile
  Done in test-mode; real provider Missing by design). Payout provider —
  **Missing** (no payout code). KYB/tax — **Missing** (no matches in
  `apps/api/src`). This milestone builds the adapters, honestly labelled.

**Entry:** D8 exit; legal drafts (paid-listing terms, payout/tax
responsibility) reviewed before any real settlement path is enabled.
**Exit:** test-mode purchase → accrual → statement → test payout posts
balanced entries; reconciliation report = zero breaks; refund/chargeback/
payout-failure/hold cases each post correct reversals and converge under
webhook replay and out-of-order delivery; closed statements immutable;
KYB/tax UIs show `not_configured` honestly in non-test environments.
**Scenarios:** G8 (money failures) landed; G1 remainder (test payout +
reconciliation clean) — with D10's metric-equality segment this completes
G1; G7 segment (trial-cap enforcement under paid plans).
**Evidence:** ledger reconciliation over portal-driven purchases, webhook
replay/reorder suite, statement-immutability tests, legal-draft checklist.

## D10 — Analytics and observability

**Goal:** Event pipeline consumption, rollups, dashboards, insights, error
explorer, SLOs/alerts, exports, query API, and metric-equality tests —
every number server-computed with sample size and date, identical in
portal, storefront, and ledger.

**Scope**
- Rollup layer materialized from outbox events (D3/D6) + `runs`,
  `installations`, `reviews`: per-agent/per-version rollups in Postgres;
  portal reads rollups, never raw scans. OLAP adoption only when measured
  cardinality forces it (ADR with trigger metrics; read-path contract
  survives the swap). D10 is a **consumer** of the outbox — it defines no
  new event source.
- Dashboards + insights + error explorer in `apps/developer` (own-agent
  aggregates only, org-scoped, k≥10 suppression: suppressed cells render
  "Too few workspaces to show", never 0). Charts: hand-built SVG pattern
  first (existing `Charts.tsx` approach extracted to `packages/ui`); a
  chart lib only via ADR + dependency approval.
- SLOs/alerts (operator-facing: outbox depth, reconciliation status, audit
  verification) vs publisher insights (own aggregates) kept on separate
  surfaces with separate auth (`02` §8.10d). Exports CSV/JSON +
  `/dev/v1/analytics/*` query API, token-scoped (`analytics:read`).
- Metric-equality tests: portal numbers == storefront numbers == ledger
  values within stated freshness; export == UI exactly.

**Needs (platform)**
- M3 storefront — **Done** (the comparison surface). M7 runtime — **Done**
  (runs are the raw material; `run.source` separates consumer/publisher/
  eval traffic). M8 billing — **Partial** (ledger Done test-mode; revenue
  rollups portal-side Missing). M10 trust stats — **Done** on-read today
  (`reviews/service.ts`); rollup tables / OLAP — **Missing** (no rollup
  tables, no OLAP dep in `apps/api/package.json`).

**Entry:** D3/D6 outbox live (events worth consuming exist); seed/live
agents with runs exist for figures.
**Exit:** rollup reconciliation (rollup == raw counts within stated
freshness); metric-equality suite green across portal/storefront/ledger;
"not enough runs yet" states under threshold; export matches UI numbers
exactly; operator alerts fire on simulated outbox-depth breach.
**Scenarios:** G1 segment (identical analytics in portal and storefront —
the last G1 segment outstanding after D9).
**Evidence:** reconciliation report, metric-equality test output,
threshold-state screenshots, export-vs-UI diff (empty).

## D11 — Engagement

**Goal:** Reviews + responses, support inbox, run-sharing consent,
incidents/status pages, advisories, notifications, and webhooks — the
publisher's ongoing relationship surfaces, all riding the D3/D6 outbox.

**Scope**
- Publisher responses to consumer reviews (`POST /dev/v1/reviews/:id/response`,
  one per review, attributed to org, plain-text policy as storefront);
  aggregates recompute on review deletion (existing rule).
- Support inbox: consumer→publisher support threads scoped by org;
  run-sharing with consent scope (redaction of secrets/PII per scope),
  revocation cutting access within its bound, shared link dying with
  revocation, every access audit-logged.
- Incidents/status pages + advisories (publisher-published, plain language,
  versioned); notifications via outbox consumers (in-app + email adapter
  with honest `not_configured` SMTP states).
- Outbound webhooks to publishers: signed (HMAC), replay-safe, idempotent
  receivers, documented retry/backoff with jitter and capped attempts,
  auto-disable after sustained failure, SSRF defence at save **and** send
  time (private/metadata/rebinding targets rejected both times).

**Needs (platform)**
- M10 reviews/evals/trust — **Done** (consumer reviews, verified-run
  computation, votes). D6 review/rollout surfaces + outbox — prerequisites
  from this track. M12 audit/notifications — **Partial** (hash chain,
  per-member notifications table, migration `0012` Done; publisher-facing
  inbox/webhooks Missing). Generic SSE completed in D3 for release pages;
  notification topics reuse it.

**Entry:** D6 exit (live agents, outbox consumers exist).
**Exit:** shared-run view proves secrets/PII absent (string-scan assertion)
and dies on consent revocation; webhook receiver verifies signatures,
retries on schedule, and auto-disables after sustained failure with
publisher notification; review response attributed and aggregated
correctly; status-page incident lifecycle audited end to end.
**Scenarios:** G9 (support shared run) and G13 (webhooks) landed; G14
segment (support inbox intake for deletion requests — deadline tracking
and completion receipt verified at D13).
**Evidence:** redaction string-scan test, webhook delivery/retry/
auto-disable suite, consent-revocation timing measurement.

## D12 — Preview channels, Tools, Teams, editorial

**Goal:** Private preview channels + waitlists, Tool/Team listings, and an
editorial console — distribution still gated, not public by default.

**Scope**
- Private preview channels: invite-only installs of pinned preview versions
  (distinct from D2's Listing Preview render tokens — channels install,
  previews only render); waitlists with invite redemption; preview runs
  carry a channel flag excluded from public success-rate/revenue
  aggregates (public-set invariants still hold).
- Tool listings + Team listings (consumer agent teams are M11, **Done** —
  this milestone surfaces them as listable entities with their own install
  semantics; org RBAC from D1 is a different concept, do not conflate).
- Editorial console (internal, `apps/review` network tier): featuring/
  curation records that derive storefront placement from records only;
  editorial picks never fabricate ratings or ranks — placement is labelled
  as editorial, with sample-size/date rules unchanged for computed stats.

**Needs (platform)**
- M9 installs/updates/trials/schedules — **Done** (pinned installs, update
  approval flow, `installations/service.ts`, migration `0009`). M11 teams
  — **Done** (agent teams only, `teams/{dag,service}.ts`, migration
  `0011`). D6 rollout/review — this track. Preview-channel/waitlist/
  editorial surfaces — **Missing** until here.

**Entry:** D6 exit (live agents + rollout machinery); M9/M11 Done patterns
reused.
**Exit:** invited user installs a pinned preview version and submits
feedback that lands in the developer inbox + audit; preview metrics
provably excluded from public aggregates; uninvited install denied;
waitlist invite single-use and expirable; editorial placement renders
labelled on the storefront.
**Scenarios:** G12 (preview channel) landed.
**Evidence:** preview-channel e2e, aggregate-exclusion reconciliation,
invite lifecycle tests, editorial-placement screenshots.

## D13 — Hardening and release candidate

**Goal:** Security review against the threat model, abuse simulation,
load/soak/chaos, accessibility audit, docs completeness, fresh-clone
cross-app golden path, final audit report, and honest limitations — the
portal meets the platform's M13/M14 bar or says exactly where it does not.

**Scope**
- Rate limits: per-token and per-org (publish/upload/eval endpoints) on the
  existing DB-backed store (`rate_limit_hits`, migration `0013`; today
  auth-endpoints-only) — generalized limiter, Postgres store, no Redis.
- Security review pass (authz matrix re-run incl. D6 hardware-key gate,
  upload/SSRF re-test, token-leakage scan, dependency audit) as a release
  gate; findings fixed with regression tests or listed as waived with
  reasons. Abuse simulation: token spraying, upload bombs, webhook SSRF,
  review-queue social-engineering fixtures.
- Load/soak/chaos for portal hot paths (upload assembly, validate, submit,
  review decision, SSE fan-out, outbox relay kill/restart); durations
  honestly labelled by what actually ran (M13 short-run precedent).
- Accessibility audit at 375/768/1280 across `apps/developer` +
  `apps/review` (keyboard, focus visibility, contrast, reduced motion,
  screen-reader pass notes); docs completeness (error catalog from D7
  matches code; runbooks for start/stop/backup/rollback).
- Fresh-clone proof: clone → install → migrate (incl. org/outbox/rollup
  tables) → seed → root `pnpm verify` + portal e2e (full G1–G14 suite) on a
  clean machine; evidence JSON in `docs/evidence/` style. Final audit
  report + honest-limitations list (what is test-mode, what is
  `not_configured`, what was not run).

**Needs (platform)**
- M13 hardening — **Partial**: DB rate limiter (auth only), audit clean,
  short-run load probe, 4h soak incomplete per `PROGRESS.md`. M14
  fresh-clone — **Done** pattern (migrations `0000`–`0016` clean apply,
  `pnpm verify` green, evidence `m14-fresh-clone.json`). All D0–D12
  surfaces are the audit subject.

**Entry:** D12 exit.
**Exit:** security review closed or waivers listed; load/soak/chaos
evidence recorded with actual durations; a11y audit passed or defects
listed with owners; fresh-clone G1–G14 suite green; root `pnpm verify`
includes portal; `PROGRESS.md` updated; final audit report filed.
**Scenarios:** G1–G14 all re-run on the fresh clone; G14 (data deletion)
completes here (deadline clock, breach alert, idempotent audited
completion, tenant isolation throughout).
**Evidence:** `docs/evidence/d13-*` set mirroring the M13/M14 layout;
audit report; screenshot set at 375/768/1280 for both new apps.

---

## Sequencing risks

1. **Tenancy is the one-way door.** Every portal table designed before the
   org/`org_id` decision (D1) becomes a migration later. Mitigation: D1
   and its ADR gate D2+; the `publishers` owner/`org_id` backfill is
   trivial now (seed publishers only) and painful after real publishers
   exist. Never build portal features on `workspaces` tenancy "for now".
2. **Split-brain manifest contract.** The Zod manifest lives in
   `packages/contracts` (`AgentDetailSchema`) while the validator lives in
   `apps/api/src/catalog/validate.ts`. If D2/D3 build portal validation
   against the API-local copy, CLI/editor/API will drift. Mitigation:
   contracts-adoption ADR before D2 (D0/D3), validator diagnostic codes
   become part of `packages/contracts`; the contract package is adopted,
   not renamed (`02-architecture.md` §7.4).
3. **Signing key custody + trusted publishing ordering.** D3 wants
   server-custodied Ed25519 keys; D7 wants OIDC federation. Designing
   custody in D3 without the D7 threat model risks keys that can't be
   rotated or bound to CI identity. Mitigation: D3 ships server-custodied
   keys behind the `SigningService` interface; D7 swaps the trust root
   without changing the signature format (already canonical-JSON Ed25519).
4. **Money before legal/providers.** D9 tempts fake-complete payouts/KYB.
   The platform's honest pattern (test-mode provider, `not_configured`
   states) must hold: ledger-accurate pending balances are fine, settled
   fake payouts are a trust violation. Legal drafts (paid-listing terms,
   tax responsibility) gate real settlement, not the adapter contracts.
5. **UI extraction drag.** `packages/ui` extraction (D0) can metastasize
   into a rewrite of `apps/web`. Mitigation: shims + tranche discipline
   (tokens → primitives → patterns), portal consumes read-only until web
   migrates; freeze new web-only primitives from D0 on. Exit is
   screenshot-identical output, not "looks the same".
6. **Reviewer access is the highest-value target.** A hidden route or a
   role flag is not isolation. Mitigation: `apps/review` deploys
   internal-only with SSO + hardware key enforced server-side per call
   (`02` §7.2); D6 cannot start taking decisions until the entry gate is
   demonstrated. No milestone may "temporarily" reuse the admin flag.
7. **CI reality vs CI file (corrected).** The workflow header still claims
   activation is pending a GitHub remote — that is stale: the
   `MITfellow/Keepflow` remote exists, and the workflow actually runs web
   `verify` (lint/typecheck/unit/contract/build), API typecheck + test,
   and Storybook build. It still omits API lint, DB-backed tests, and any
   e2e. Portal gates must be added deliberately (D0/D13), not assumed;
   this file claims only what was read in `ci.yml` (2026-12-09).

## Build-as-contract / adapter (when a prerequisite is missing)

Rule: build the *interface and its honest `not_configured`/test-mode
implementation* now; never fake the missing system behind a plausible UI.

| Missing prerequisite | Build now (contract/adapter) | Explicitly not faked |
|---|---|---|
| Real payment/payout provider (D9) | `PayoutProvider` interface + labeled test-mode impl beside `billing/provider.ts` | Settled payouts, real balances |
| KYB/tax (D9) | Verification state machine + `not_configured` states, ledger-ready accruals | "Verified" badges, tax forms |
| OIDC IdP/JWKS lib (D1/D7) | `IdentityVerifier` adapter with one local test IdP; SAML deferred | Hand-rolled JWT/OIDC parsing |
| Reviewer hardware key (D6 gate) | WebAuthn/FIDO2 enrollment claim checked server-side per review call | Admin-flag or TOTP-only reviewer sessions |
| Outbox tech (D3, completed D6) | `DomainEvent` contract + Postgres outbox table + relay in the orchestrator transaction; tech by ADR | In-request "events" claimed durable |
| OLAP store (D10) | Rollup tables in Postgres fed by outbox events + reconciler; OLAP replaces reads later | Columnar-shaped APIs over raw scans |
| Resumable upload (D3) | Chunk session/part protocol over today's ZIP limits | One-shot 50 MiB POSTs called "resumable" |
| Passkeys/email (D1/D11) | WebAuthn ceremonies + `not_configured` SMTP states | The current fake passkey button pattern |
| Editor/chart libs (D2/D4/D10) | Hand-built SVG charts (existing pattern); editor host via ADR | Canvas chart clones, homegrown editors |

## ADR list to write during the build

1. **Org tenancy migration** (D1, before D2): organizations layered on
   workspaces as the portal tenant; `org_id` placement; RLS policy design;
   publisher backfill. *One-way door — highest scrutiny.*
2. **Contract package adoption** (D0/D3): `packages/contracts` adopted as
   the contract package per `02-architecture.md` §7.4 (no rename);
   `/dev/v1` additive schema policy; versioning policy for contracts;
   validator diagnostic codes enter the package.
3. **Outbox technology** (D3): DECIDED — Postgres outbox table + relay
   (02 §9, ADR-0008); pg-boss rejected unless revisited by ADR. Delivery
   semantics at-least-once + idempotent consumers on `event_id`. Needed at
   D3 because the orchestrator transactions depend on it; **not** deferred
   to a late milestone.
4. **UI extraction staging** (D0): tranche order, shim policy, token
   ownership, when web moves vs freezes; screenshot-identical as the gate.
5. **Reviewer isolation** (D6 entry gate): internal-only deployment +
   SSO + hardware key (`02` §7.2); rejected alternatives (role-flag route,
   IP allowlist alone, TOTP-only) recorded with reasons.
6. **OLAP store** (D10): Postgres rollups now; trigger metrics for adopting
   a columnar store; read-path contract that survives the swap.
7. **Payments test-adapter boundaries** (D9): what test-mode may and may
   not do in production-shaped code; provider selection criteria;
   webhook signing/dedupe rules carried over from M8.
8. **Legal drafts** (D8/D9, parallel): paid-listing terms, payout/tax
   responsibility, KYB data handling — drafts reviewed before any real
   settlement path is enabled.
9. **Signing custody & trusted publishing** (D3 draft, D7 final): key
   custody/rotation, OIDC issuer allow-list model, short-lived publish
   grants.
10. **Upload protocol** (D3): chunked-session design, quota/abuse limits,
    assembly scanning order.
11. **Hostile-review reconciliations** (CP1): ADR-0007–0010 per the CP1
    gate text above — scope supersession of the earlier publisher-surfaces
    record, `packages/contracts` adoption, outbox sequencing (D3/D6 not
    late), and reviewer hardware-key gating. *(Filenames/numbering to be
    reconciled by the owner; see handoff conflict note.)*

## Dependency map (verified 2026-12-09 exploration)

| Prerequisite | Status | Evidence |
|---|---|---|
| M0 pnpm workspace + CI | Done\* | `pnpm-workspace.yaml`; root `package.json` (`pnpm@10.20.0`, Node 22.x, `verify`); `.github/workflows/ci.yml` — \*header comment stale (remote `MITfellow/Keepflow` exists); **CI runs web `verify` + API typecheck/test + Storybook build; no API lint, no DB-backed tests, no e2e in CI** (read 2026-12-09) |
| M1 identity (auth/workspaces) | Partial | `apps/api/src/auth.ts` (scrypt, hashed opaque sessions), `routes/auth.ts`, `routes/workspaces.ts`, migrations `0001`; orgs/2FA/SSO/tokens/RLS missing (no matches in `apps/api/src`) |
| M2 manifest schema | Partial | Schema: `packages/contracts/src/index.ts` (single file, `AgentDetailSchema` :107). Validator/signing/canonical/lifecycle in `apps/api/src/catalog/{validate,signing,canonical,lifecycle}.ts` — not in contracts |
| M2 validator/scanner/signer | Done | `catalog/validate.ts` + malicious corpus tests; `catalog/signing.ts` (Ed25519, canonical JSON); `PROGRESS.md` M2 entry |
| M2 ZIP packages | Done | `apps/api/src/catalog/archive.ts` (`fflate`, limits 50MiB/200MiB/2000 entries), `agent_files` migration `0014`, admin CLI ZIP path `cli/admin.ts` |
| M2 HTTP package mutations | Missing | `routes/catalog.ts` is public GET only; mutations are CLI-only (`apps/api/src/cli/admin.ts`) |
| M3 storefront | Done | `apps/web` real-mode hybrid (`lib/api/client.ts`); `PROGRESS.md` M3 |
| M4 search + pgvector | Done | migration `0013` (vector 384 + HNSW), `search/embedding.ts`, `search/service.ts`; NDCG 0.824/recall@10 0.938 evidence `docs/evidence/m4-search-eval.json` (per `PROGRESS.md`) |
| M5 kernel policy/grants/approvals | Done | `kernel/{policy,service,injection}.ts`, migration `0005_grants.sql` |
| M6 gateway/vault | Done | `gateway/{registry,service,vault,egress,redact}.ts`, migration `0006`; stand-in provider honest |
| M7 runtime | Done\* | `runtime/{service,provider,sandbox,lifecycle}.ts`, migration `0007`; \*sandbox WSL2 env-gated (tests skip without WSL2), provider fake/OpenAI-compatible; sources = declarative+code only (`contracts` `runtimeKind`, ADR-0006 remote deferred) |
| M7 SSE | Partial | `routes/runs.ts:302` runs-only `text/event-stream` via `reply.hijack`; no generic event infra |
| M8 billing ledger/webhooks/reconcile | Done (test-mode) | `billing/{ledger,service,plans,provider}.ts`, migration `0008` (+`0015/0016` idempotency fixes); real provider missing by design (`provider.ts:4-9`) |
| M9 installs/updates/trials/schedules | Done | `installations/{service,schedule}.ts`, migration `0009` |
| M10 reviews/evals/trust | Done | `reviews/service.ts`, `evals/service.ts`, migration `0010` |
| M11 teams | Done (agent teams) | `teams/{dag,service}.ts`, migration `0011` — consumer agent teams, **not** org RBAC |
| M12 audit/notifications/settings/export | Partial | `audit.ts` hash chain, `notifications` migration `0012`, `workspace/service.ts` export/settings/deletion; publisher-facing audit/export missing |
| M13 rate-limit store | Partial | Postgres `rate_limit_hits` (migration `0013`, `rateLimit.ts`) auth-endpoints-only; no Redis dep; 4h soak incomplete per `PROGRESS.md` |
| M14 fresh-clone | Done | `PROGRESS.md` M14 entry; migrations `0000`–`0016` apply clean; `docs/evidence/m14-fresh-clone.json` |
| Organizations / `org_id` / RLS | Missing | `workspaces` is the tenant (`schema.ts:60-83`); no `organization`/`org_id`/RLS anywhere in `apps/api/src`; `publishers` has no owner column (`schema.ts:85-93`) |
| 2FA / passkey / TOTP | Missing | Backend absent; planned-only in `docs/03-data-model.md:12,176`, `docs/04-api.md:33`; web passkey button fakes login (`apps/web/src/app/sign-in/page.tsx:53-58`), flagged in `PROGRESS.md` review list |
| SSO OIDC/SAML | Missing | No OIDC/SAML code or deps (`apps/api/package.json`) |
| API tokens | Missing | No `api_tokens` table/code (planned in `docs/03-data-model.md:176`); session cookies only |
| OIDC trusted publishing | Missing | Signing is Ed25519 env keys via operator CLI (`catalog/signing.ts`, `cli/admin.ts keygen`) |
| Outbox/event pipeline | Missing | No outbox table/worker; "outbox" matches are only the `mail.send` resource pattern fixture; notifications are direct inserts |
| Analytics rollups/OLAP | Missing | Stats computed on read (`reviews/service.ts`); no rollup tables; no OLAP dep in `apps/api/package.json` |
| KYB/tax adapters | Missing | No matches in `apps/api/src` |
| Payout provider adapter | Missing | `billing/provider.ts` covers buyer checkout (test-mode) only |
| `packages/ui` extraction | Missing | UI lives in `apps/web/src/components/{ui,patterns,shell,domain}` (48 files); `packages/` contains only `contracts` |
| Developer CLI / SDK | Missing | Operator admin CLI only (`apps/api/src/cli/admin.ts`, `admin` script); no `packages/cli`, no SDK package |
| Resumable uploads | Missing | In-memory `unzipSync` import; 1 MiB body limit (M13); `FileDropzone.tsx` is presentational |
| SSE infra (generic) | Partial | Runs route only (above) |
| CodeMirror/diff/chart libs | Missing | Absent from `apps/web`, `apps/api`, `packages/contracts` `package.json` deps; charts are hand-built SVG (`components/patterns/Charts.tsx:7`) |

**Checkpoints:** CP1 = this file passes the hostile-review gate. Next
action: D0 (UI extraction + identical-baseline proof + both shells), then
**CP2**. CP3 after D3's first real package; CP4 after D6's
publish→review→live golden path.
