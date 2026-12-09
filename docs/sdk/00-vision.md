# Agent SDK — Vision

**Status:** Milestone 0 planning document (Agent SDK Master Build Prompt §0, §2, §4). No SDK, protocol, or Runtime v2 behaviour is implemented by this file.
**Index / canonical names:** `docs/sdk/README.md` (binding name table and inherited decisions).
**Companion:** ADR-0011 (`docs/adr/ADR-0011-sdk-companions-absent.md`) — original Platform/UI/Portal companion prompts absent from `docs/inputs/`; in-repo record + supplied SDK prompt (2026-12-09) are operative.

Normative detail lives in sibling files, not here: requirements `01-requirements.md` (`S-001…`), architecture `02-architecture.md`, ARP RFC `03-protocol.md`, durable semantics `04-semantics.md`, API design `05-api-design.md`, security `06-security-model.md`, test strategy `07-test-strategy.md`, compatibility `08-compat-policy.md`, patterns `09-patterns-cookbook.md`, SDK-local ADRs in `adrs/`. This file defines intent, boundaries, and measurable outcomes only.

---

## 1. Product thesis

> The Agent SDK is a complete agent-engineering platform — protocol, languages, durable runtime, tools, tests, and console — not a chat-completion wrapper.

A chat wrapper answers one prompt. An agent-engineering platform must also answer, deterministically and across process death: *what authority did this run hold, what did it spend, what journalled effects already happened, who approved the irreversible step, what happens on replay, and what can the user see?* If any answer requires authors to hand-roll their own queue, ledger, approval store, or test double, the SDK has failed at its thesis.

### 1.1 Three pillars, one contract surface

| Pillar | Canonical artefact (`docs/sdk/README.md`) | Owns | Must never do | Specified in |
|---|---|---|---|---|
| **P-A. ARP protocol + conformance** | ARP `arp/1` (`arp/<major>`), `packages/arp-spec` (`names.json` is the machine-readable name table) | Framing, envelope/meta, handshake, message catalogue, streaming credits, errors, versioning; golden transcripts; conformance harness inputs | Depend on a sandbox technology, language, or transport vendor; embed secrets or tenant data in public frames | `03-protocol.md`, `07-test-strategy.md`, `08-compat-policy.md` |
| **P-B. TS / Py SDKs + tooling** | `@agentstore/agent` (`packages/sdk-ts`), `agentstore-agent` / `agentstore_agent` (`packages/sdk-py`), `@agentstore/test` / `agentstore-test`, `@agentstore/tool-server` / `agentstore-tool-server`, `@agentstore/agent-ui` (`packages/agent-ui`), `@agentstore/lint-ts` / `agentstore-lint-py`, `@agentstore/codegen`, CLI `agentstore` (`packages/cli`) | Layer 0–3 agent authoring, typed errors, codegen from `arp-spec`, test doubles, tool-server authoring, linters, manifest generation (`agentstore.manifest.json`, Manifest v2) | Fabricate outputs in production paths; fork contracts that exist in `packages/contracts`; invent capability claims the runtime cannot honour | `05-api-design.md`, `09-patterns-cookbook.md` |
| **P-C. Runtime v2 host** | `services/runtime-host` (+ `history-store`, `timer-scheduler`, `memory`, `artifacts` per `02-architecture.md`), integrating at `apps/api/src/runtime` | Durable execution, journal/replay, timers/waits/signals, budgets, HITL pause/resume, tenant-partitioned history, audit | Execute agent code outside the sandbox boundary (ADR-0004); grant ambient authority; silently re-execute a journalled effect | `04-semantics.md`, `06-security-model.md` |

**Zero impedance mismatch** is an engineering constraint, not a slogan: one normative ARP specification generates constants, types, and golden transcripts for every language; one `run.source` vocabulary (ADR-0008) is used by API, runtime, portal, and SDK; one history key `(tenant_kind, tenant_id, run_id)` (ADR-0010) is used by host, store, and replay tooling. Where a language idiom differs, the *wire and journal semantics do not* (`05-api-design.md`).

**Proof client, not a third pillar:** Go (`github.com/agentstore/sdk-go`, `packages/sdk-go`; placeholder host per `docs/sdk/README.md`) is a conformance/proof client. It proves the protocol is language-portable. It is not a supported Layers 0–3 SDK until an ADR promotes it (`08-compat-policy.md`).

### 1.2 What “complete platform” excludes by definition

Model quality, prompt cleverness, and provider choice are inputs, not the product. The SDK product is the *guarantee surface around* non-deterministic model/tool effects: durability, authority, spend, approval, testability, and legibility. A feature that improves an answer but weakens any guarantee is a regression, not a feature.

---

## 2. Mission outcomes

Each outcome below is a *target property* to be specified in `01-requirements.md` and proven in `07-test-strategy.md`. None is claimed implemented by this document. Current platform baseline: `PROGRESS.md` top entry (2026-12-09 completion batch: sandbox privilege-drop + namespaces, kernel-gated execution, DB rate limiter, ZIP import, pgvector; test-mode providers still report `not_configured` honestly).

| # | Outcome | Meaning | Guarantee boundary (honest) | Evidence required |
|---|---|---|---|---|
| O1 | **Survive crashes & redeploys** | A run whose process dies mid-step resumes from journalled history without duplicating journalled effects or losing approvals/budget state | Exactly-once external effects only where the tool honours the gateway idempotency key; otherwise at-least-once (README honest-guarantee posture; `04-semantics.md` idempotency matrix) | Crash-fuzz kills at every step boundary; replay-equivalence checks (`07-test-strategy.md`) |
| O2 | **Sleep days–weeks at zero compute** | Timers, waits, and signals park the run in `history-store` + `timer-scheduler`; no polling process, no busy worker | Sleep requires the timer/wait to be declared in agent code; undeclared `sleep()` in user code is non-deterministic and outside the contract (`04-semantics.md`) | Virtual-time tests advancing days in milliseconds; zero-worker assertion |
| O3 | **Hard hierarchical budgets** | Spend caps compose: run ≤ agent ≤ installation/organisation ceiling; exhaustion stops new model/tool calls, it does not merely warn | Budgets are minor-unit integers (USD cents) at the ADR-0009 ledger boundary, even if docs examples show decimal dollars | Property tests: no path spends past cap under concurrency/retry (`04-semantics.md`, `06-security-model.md`) |
| O4 | **Native HITL approvals & forms** | Approval/input is a first-class durable wait (`waiting_input`; legacy `waiting_approval` alias during transition per README), rendered via S-UI touchpoints, not a callback hack | Approval binds to the exact call/effect it authorises (call-scoped, expiring, deny-by-default); a generic “user clicked OK sometime” is not an approval | Negative tests: expired/wrong-call/replayed approval denied (`04-semantics.md`, `06-security-model.md`) |
| O5 | **Deterministic tests + time-travel replay** | A recorded run replays step-for-step in virtual time; tests stub model/tool/time/randomness at the `@agentstore/test` boundary and assert the journal, not just final output | Replay determinism covers SDK-controlled effects; provider-side non-determinism is recorded as data, never re-rolled silently | Golden transcripts (`03-protocol.md`); replay-test gate in CI (`07-test-strategy.md`) |
| O6 | **Legible user-facing execution narrative** | The Run Console / S-UI shows who did what, under which permission, at what cost, awaiting what — in plain language, derived from the journal | Narrative is rendered from journalled events only; steps that were not journalled are not narrated into existence | Journal-completeness tests; UI critique at 375/768/1280 (`docs/design-system.md` floor applies) |

Outcomes O1–O6 are conjunctive. A runtime that is durable but illegible, or legible but over-budget, has not met the mission.

---

## 3. Engineering principles (Prompt §2)

Decision rules. Where a feature conflicts with a principle, the feature loses or requires an ADR (`adrs/`). The brief enumerates thirteen named principles; P9/P10 below split “boring stability” and “API snapshots” so the set totals fourteen testable rules. Operational meaning is stated for *this* repo.

| # | Principle | Operational meaning in this repo |
|---|---|---|
| P1 | **Zero ambient authority** | Every model/tool/memory call carries an explicit, attenuable capability derived from the installation grant; `06-security-model.md` taint lattice starts at deny. Violation: any code path reaching a tool, secret, or network egress without a journalled grant check. |
| P2 | **Stratified layers 0–3, zero lock-in** | Layer 0 = raw ARP; Layer 1 = language-neutral typed primitives (`05-api-design.md`); Layer 2 = patterns (`09-patterns-cookbook.md`); Layer 3 = templates/hybrids. Dropping from L3→L1 must be mechanical, with no proprietary state only L3 can read — journal format is ARP, not SDK-private. |
| P3 | **Durable by default** | Every step is journalled before its effect is considered done (`04-semantics.md`); in-memory-only execution is an explicit test/preview mode (`run.source=developer_test\|preview`), never the production default. |
| P4 | **Explicit determinism boundary** | Code between steps must be replay-deterministic; model calls, time, randomness, and tool effects are boundary effects recorded as data. The boundary is enforced by lint (`@agentstore/lint-ts`, `agentstore-lint-py`) and replay tests, not by convention alone. |
| P5 | **End-to-end schema truth** | Manifest v2, ARP envelopes, journal entries, budgets, and error shapes share generators in `packages/arp-spec` + `packages/contracts`; a field that exists in the UI but not the schema (or vice versa) is a defect. UI/API/CLI render one source. |
| P6 | **Testable by construction** | Every primitive ships with a `@agentstore/test` double, a failure-path example (`05-api-design.md`), and a conformance case. If it cannot be tested without a real provider, network, or wall clock, it ships behind virtual time/seams in `07-test-strategy.md`. |
| P7 | **Human-legible execution** | Journal entries are written for a non-engineer reader first (plain-language step, authority, cost, outcome) and machine second; O6 narrative is a projection of the journal, never a parallel log invented for the UI. |
| P8 | **One spec, native idioms** | Semantics are defined once (`03-protocol.md`, `04-semantics.md`); TS and Py idioms differ in ergonomics only. Cross-language parity is a conformance gate (`07-test-strategy.md`), including identical golden transcripts. |
| P9 | **Boring stability** | Prefer proven mechanisms (append-only journal, transactional history store, monotonic timers) over novel runtime machinery; new moving parts require an ADR with a rollback. “Boring” is the reliability strategy for O1/O2. |
| P10 | **API snapshot gating** | Public ARP/SDK/IR surfaces are snapshot-tested (`08-compat-policy.md`); an unreviewed snapshot diff fails CI. Breaking changes need a major version (`arp/<major>`) and a codemod path, never a silent rename. |
| P11 | **Progressive disclosure** | Rung 1 (stateless call) must work without learning journals, budgets, or HITL; each rung adds exactly the concepts its guarantees require (`09-patterns-cookbook.md` templates start at the rung the author needs). |
| P12 | **Brutally honest guarantees** | Docs, errors, and UI state the boundary every time: at-least-once vs exactly-once, `reviewed` ≠ `verified` ≠ `runnable`, `runnable=false` until hosted execution exists. Prompt-injection defences “reduce blast radius; never prove an LLM safe” (README). Overclaiming is a release-blocking defect. |
| P13 | **Radical dogfooding** | AgentStore’s own surfaces (Studio interpreter `agents/studio-interpreter`, portal workflows, evals) are built as SDK agents on Runtime v2. A platform capability that internal teams route around is treated as missing, regardless of demo success. |
| P14 | **Zero fake outputs** | Production paths never fabricate model/tool results, success rates, or approvals. Test doubles live only in `@agentstore/test` / `agentstore-test` and test directories (README). A `not_configured` provider error is correct behaviour; a plausible invented answer is a critical bug. |

Carried platform invariants (unchanged): agents run only inside the sandbox; permissions deny-by-default, scoped, revocable; every agent action logged and user-visible; tenant isolation (no cross-tenant reads); money in integer minor units, idempotent, reconciled; published versions immutable. See `FABLE-STANDARD.md` §8, `docs/portal/00-vision.md` §6.

---

## 4. Target personas

Seven personas (Prompt §4). “Primary rung” uses the ladder in §5. Success signals are observable behaviours, not satisfaction scores.

| Persona | Job-to-be-done | Primary rung(s) | Success signal | Hesitation / failure mode |
|---|---|---|---|---|
| **Product app developer** | Ship an agent feature inside an existing app (TS or Py codebase) without operating infra | 1–3 | First durable agent in production; crash test passed in CI; run narrative embedded via `@agentstore/agent-ui` | SDK forces a rewrite of app auth/billing; journal concepts leak before value appears |
| **Enterprise platform team** | Offer agents to many internal teams under org policy, budgets, audit, SSO/OIDC | 3–5 | Org-level budgets enforced across teams; tenancy tests prove isolation; audit export reconciles to ledger | No hierarchical budget/attenuation; tenant partitioning unclear (ADR-0010 keys); efficacy unprovable to auditors |
| **ML / applied-AI engineer** | Iterate on prompts/models/tools with reproducible evals and replayable failures | 2–4 | Same recorded run replays identically in virtual time; eval suite gates promotion; provider swap is config, not code | Non-determinism sneaks past the boundary (P4); eval reads fabricated doubles (P14) |
| **Indie builder / publisher** | Publish a listing, understand review, get paid — without becoming a platform engineer (`docs/portal/00-vision.md` personas extend here) | 1–3 | Template agent submitted, reviewed, installed; budgets/permissions plain-language in listing and Run Console | Gates opaque; permission widening unclear; no test environment before submit |
| **Tool-server author** | Expose a versioned tool safely for many agents, honouring idempotency and scope | 2–5 | Tool declares effects/idempotency/scope in schema; gateway rejects out-of-scope calls; duplicate delivery is safe | Tool effect declared exactly-once but delivered at-least-once (P12 violation); secret handling ad hoc |
| **Framework author / migrator** | Port agents from another framework, or build a framework *on* ARP L0/L1 | 0(=L0)–2, then 4–5 | Existing agent runs on ARP golden transcripts; L1 primitives sufficient to rebuild prior patterns; migration codemod exists | Lock-in at L2/L3 (P2 violation); parity gaps between TS and Py idioms |
| **AgentStore internal team** | Build Studio, portal, eval, and flagship agents on the same guarantees offered externally | 3–5 | `agents/studio-interpreter` + flagships (`agents/flagship/`) run in production path; no privileged internal bypass | Internal bypasses become the de facto API (P13 violation); two runtime truths |

Note: portal publisher roles (Owner/Admin/Developer/Analyst/Support/Billing, `docs/portal/00-vision.md` §4) are *account* roles inside the “indie builder / publisher” and “enterprise platform team” rows, not additional SDK personas.

---

## 5. Ambition ladder (Rungs 1–5)

Reading rule: a rung is *earned* only when its “must be true” row passes in `07-test-strategy.md`. Marketing a higher rung without the row is a P12 violation.

| Rung | Capability | Example agent | What must be true |
|---|---|---|---|
| **1 — Stateless reactive** | Single-purpose agent: model call(s) + read-only/single tools, one run record, no cross-run memory | “Summarise this document” (`agents/reference/` starter) | Permission check journalled per call; per-run budget cap enforced; output schema-validated; failure returns typed error, never fabricated text (P14). No durability claim made. |
| **2 — Supervised tool agent** | Multi-step tool use with deny-by-default grants, HITL approval for irreversible/high-risk effects, cost accounting | “Book travel under $800; ask before paying” | Approval bound to exact call, expiring, deny-by-default (O4); spend cannot exceed cap under retry/concurrency (O3); every tool effect journalled with authority (P1, P7). |
| **3 — Durable long-running** | Runs sleep on timers/waits/signals for days–weeks, survive crash/redeploy, resume exactly where journalled | “Monitor this tender; act when deadline < 7 days” | Crash-fuzz at every step boundary passes (O1); sleep consumes zero worker compute (O2); replay in virtual time reproduces journal (O5); `waiting_input`/`sleeping` states distinct and observable. |
| **4 — Hierarchical / multi-agent** | Parent agents delegate to sub-agents/teams with attenuated authority and composed budgets; sagas/compensation for partial failure | “Research → draft → legal-check” team (cf. `docs/05` Team DAG) | Child authority ⊆ parent grant (attenuation, `06-security-model.md`); child spend counts against every ancestor cap; compensation steps are themselves journalled, idempotent, and budget-checked; cross-tenant delegation impossible. |
| **5 — Production platform service** | Fleet-scale hosting: many tenants, eval/replay gates in CI, Studio/portal dogfood, S-UI Run Console + Dev Console, portal SDK Hub | Flagship agents (`agents/flagship/`) + Studio interpreter as reference deployments | Conformance + crash-fuzz + replay gates green in CI (`07-test-strategy.md`); tenant isolation proof per ADR-0010; O6 narrative complete for every journalled step; API snapshots frozen per `08-compat-policy.md`. |

Rung ≠ version. An agent may be published at Rung 2 and promoted to Rung 3 by adding durability without changing its listing identity; promotion requires the new rung’s evidence, not a copy edit.

---

## 6. Scope

### 6.1 In scope, mapped to repo topology

| Capability | Canonical location | Specified / built via |
|---|---|---|
| ARP `arp/1` specification, framing, envelope, handshake, message catalogue, errors, versioning, golden transcripts | `packages/arp-spec` | `03-protocol.md`, `07-test-strategy.md` |
| TS SDK (Layers 0–3), Py SDK (Layers 0–3) | `@agentstore/agent` (`packages/sdk-ts`); `agentstore-agent` (`packages/sdk-py`) | `05-api-design.md`, `09-patterns-cookbook.md` |
| Go proof client (protocol portability proof only) | `github.com/agentstore/sdk-go` (`packages/sdk-go`, placeholder host) | `03-protocol.md` golden transcripts |
| TS/Py test harnesses (doubles, virtual time, replay fixtures) | `@agentstore/test` (`packages/test-ts`); `agentstore-test` (`packages/test-py`) | `07-test-strategy.md` |
| Tool-server authoring (TS/Py), gateway idempotency contract | `@agentstore/tool-server` (`packages/tool-server-ts`); `agentstore-tool-server` (`packages/tool-server-py`) | `03-protocol.md`, `06-security-model.md` |
| Agent UI kit (Run Console primitives, approval/input surfaces) | `@agentstore/agent-ui` (`packages/agent-ui`); shared primitives only from `packages/ui` | `05-api-design.md` (S-UI), `docs/design-system.md` |
| Linters (determinism, authority, schema, honesty rules) | `@agentstore/lint-ts` (`packages/lint-ts`); `agentstore-lint-py` (`packages/lint-py`) | `06-security-model.md`, `07-test-strategy.md` |
| Codegen (ARP → TS/Py/Go constants/types; Manifest v2; `names.json` distribution) | `@agentstore/codegen` (`packages/codegen`) | `03-protocol.md`, `08-compat-policy.md` |
| CLI (author, test, replay, publish-adjacent commands; extends portal D7) | `agentstore` (`packages/cli`) | `01-requirements.md`, portal skill D7 |
| Runtime v2 host + history store, timer scheduler, memory, artifacts | `services/runtime-host` (+ modules/services per `02-architecture.md`); M2 integration at `apps/api/src/runtime` | `02-architecture.md`, `04-semantics.md` |
| Manifest v2 (`agentstore.manifest.json`) generation + validation | Generated by `@agentstore/codegen`; contracts in `packages/contracts` | `03-protocol.md`, `docs/05` lineage |
| Studio interpreter (dogfood SDK agent) | `agents/studio-interpreter` | `09-patterns-cookbook.md` (P13) |
| Reference & flagship agents | `agents/reference/`, `agents/flagship/` | Rungs 1–5 evidence |
| Sandbox profiles behind the ARP boundary | WSL2 rootless today (ADR-0004); gVisor/Firecracker as target profiles (`06-security-model.md`) | ADR-0004 |
| Model Gateway (multimodal parts incl. audio), tool gateway, vault | Existing platform services (`apps/api/src/...`); SDK consumes via ARP/tools, does not reimplement | `02-architecture.md` integration map |

### 6.2 Explicit non-goals

| Non-goal | Boundary instead |
|---|---|
| Model training, fine-tuning, GPU orchestration | SDK consumes models via the Model Gateway; training/serving infra is out of scope. A rung claim never implies training capability. |
| A bespoke programming language | Host languages are TypeScript and Python (Go proof client excepted). No DSL; determinism is lint+replay enforced, not grammar enforced. |
| Real-time PSTN/SIP telephony | Audio enters as Model Gateway multimodal parts (§02 integration). No call signalling, media pipelines, or telephony compliance surface. |
| On-device mobile / browser execution | Server/WSL2-hosted sandbox only. Any on-device execution requires a new ADR (security/tenant model changes); S-UI rendering in a browser is not execution. |
| Unrelated storefront redesigns | UI work is limited to S-UI Run Console + approval/input touchpoints (`@agentstore/agent-ui`, primitives from `packages/ui`). Storefront (`apps/web`), portal app (`apps/developer`), design system, and navigation are out of scope except where an ARP/HITL touchpoint requires a shared component. |
| Payments / checkout inside the SDK | Budgets meter against the ADR-0009 ledger; SDK never captures payment instruments. Checkout remains a platform/portal concern. |
| Production review/verification infrastructure | SDK emits evidence (journal, evals, replay); review decisions, badges, and verification remain platform/portal services (`docs/portal/00-vision.md`). SDK output never self-asserts `verified`. |

---

## 7. Success metrics (targets, not claims)

All numeric values below are **targets to be ratified** in `01-requirements.md` / `02-architecture.md` (§20.3 scale/SLO inputs). None is a measured result. A missed target is reported as missed; it is never redefined as met.

| Metric | Definition | Source of truth | Target status |
|---|---|---|---|
| Time-to-first-agent (TTFA) | Median minutes, `create` → first Rung-1 agent passing conformance locally, measured on fresh machine with no provider key (deterministic fake) | CLI telemetry (opt-in, local logs) + usability sessions | **Target:** ≤ 15 min for TS, ≤ 15 min for Py [TO RATIFY]. Guardrail: TTFA must not improve by skipping permission/budget defaults (P1/P12). |
| Conformance pass state | % of `03-protocol.md` golden transcripts + message-catalogue cases passing per language (TS, Py, Go proof) | `07-test-strategy.md` harness in CI | **Gate:** 100% for `arp/1` freeze; any transcript failure blocks release. No partial-pass claim. |
| Crash-fuzz coverage | % of step boundaries (every journal write type in `04-semantics.md`) exercised by kill-and-resume fuzz, incl. mid-effect kills | Crash-fuzz report (`07-test-strategy.md`) | **Target:** 100% of boundary classes before Rung-3 claim; per-class kill counts published with report. |
| Replay-test gate adoption | % of reference/flagship/internal agents with a replay test in CI asserting journal equivalence | CI gate inventory | **Target:** 100% of `agents/flagship/` + `agents/studio-interpreter` before Rung-5 claim [TO RATIFY for `agents/reference/`]. |
| Budget integrity | Runs exceeding any ancestor cap (property-violation count observed) | Property tests + runtime audit | **Invariant:** 0. Any occurrence is severity-1. |
| HITL binding integrity | Approvals accepted that are expired, wrong-call, wrong-tenant, or replayed | Negative tests (`04-semantics.md`) + production audit | **Invariant:** 0 accepted. Tested, not assumed. |
| Honesty defects | Surfaces claiming exactly-once / verified / runnable beyond evidence (P12/P14 violations found in review or audit) | Security review + doc lint | **Invariant:** 0 open at any checkpoint. `runnable=false`, test-mode labelling preserved until evidence changes. |
| Dogfood ratio (P13) | Internal production workflows implemented as SDK agents vs privileged bypasses | `02-architecture.md` integration map audit | **Target:** tracked per milestone; bypass count must trend to 0 at Rung 5 [TO RATIFY baseline]. |
| Sleep efficiency (O2) | Worker-seconds consumed per run-day while in timer/wait/signal sleep | `timer-scheduler` metrics (virtual-time tests, then staging) | **Target:** ≈0 measured, with method stated; never claimed from design intent alone. |

Anti-metrics (superseded by gates above): raw SDK downloads, listing counts, model-answer quality scores. None proves O1–O6.

---

## 8. Relationship to platform, UI, and portal builds

### 8.1 Precedence

1. Direct owner instructions.
2. `FABLE-STANDARD.md`.
3. **For SDK / ARP / Runtime v2 specifics, the Agent SDK Master Build Prompt wins** over platform/UI/portal derivatives where they overlap (e.g. run-state names, SDK package layout, determinism contract).
4. For shared invariants (tenancy, money, sandbox, signing, vocabulary), the owning ADR wins; conflicts escalate via a new ADR in `docs/sdk/adrs/` or `docs/adr/` — never by silent divergence. Trigger for escalation: any change to ADR-0008 vocabulary, ADR-0009 ledger rules, ADR-0010 tenancy keys, ADR-0004 sandbox boundary, or portal signing story (D3+).
5. `docs/portal/00-vision.md`, platform vision/requirements, and the design system govern portal/storefront/UI concerns *outside* the SDK touchpoints in §6.2.

### 8.2 Inherited decisions this vision must not contradict

| Decision | Binding form here |
|---|---|
| ADR-0008 vocabulary | `run.source ∈ production\|developer_test\|preview\|eval\|reviewer`; SDK run machine (execution) ≠ 18-state publication machine on `agent_versions`. Token scopes and `/dev/v1` paths unchanged. |
| ADR-0010 tenancy | Consumer runs partition by `workspace_id`; publisher/test runs by `organization_id`; history key `(tenant_kind, tenant_id, run_id)`. No cross-tenant reads; RLS GUC pattern (migration 0017) continues. |
| ADR-0009 money | Debit-positive ledger + governed accounts; SDK budgets are minor-unit integers at the ledger boundary. |
| Existing runtime | `apps/api/src/runtime` is the M2 integration point. `run_status` (8 states today) extends additively with `sleeping, waiting_signal, waiting_input, paused, continued_as_new, cancelling, completing, timed_out`; `waiting_approval → waiting_input` migration/alias decision belongs to `04-semantics.md` + ADR (README default: alias-emitted legacy during transition). |
| ADR-0004 sandbox | WSL2 rootless today; ARP must not depend on sandbox technology. |
| Packages | Shared UI primitives only from `packages/ui`; contracts/enums from `packages/contracts`; portal `apps/developer`, storefront `apps/web`. |
| Signing | Publisher-held keys / managed KMS (portal D3+); ARP bundle signing reuses that story — no server-custodied env keys. |

### 8.3 Boundary with portal and UI builds

- **Portal** owns publisher lifecycle, review, finance, and `/dev/v1`. The SDK supplies authoring, testing, replay, and execution evidence *to* those flows; it does not fork portal contracts. Portal “TS/Py SDKs as typed `/dev/v1` clients” (`docs/portal/00-vision.md` §7.1) and the agent-authoring SDKs (`@agentstore/agent`, `agentstore-agent`) are **different artefacts sharing a word** — see §9 C2.
- **UI** owns the design system and storefront/portal shells. SDK UI scope is S-UI Run Console + approval/input touchpoints via `@agentstore/agent-ui` on `packages/ui` primitives only.
- **Platform** owns catalog, kernel/grants, gateways, ledger, and sandbox. Runtime v2 extends `apps/api/src/runtime`; it does not replace kernel policy, vault, or ledger — it calls them through ARP/tool boundaries.
- Escalation path for any overlap dispute: reproduce with evidence, then ADR. “SDK prompt says so” wins for SDK/ARP/Runtime-v2 specifics; the owning ADR wins for shared invariants (§8.1).

---

## 9. Conflicts and open decisions spotted against the binding record

| # | Item | Status |
|---|---|---|
| C1 | **Principle count.** Brief asks for “14 principles” but enumerates 13 names. Resolved here by splitting P9 (boring stability) / P10 (API snapshot gating). If the prompt intends a different fourteenth, renumber via edit to this file — do not silently drop one. | Flagged; needs owner/prompt confirmation |
| C2 | **“SDK” naming collision.** `docs/portal/00-vision.md` §7.1 defines TS/Py SDKs as typed `/dev/v1` clients; `docs/sdk/README.md` defines `@agentstore/agent` / `agentstore-agent` as agent-authoring SDKs. Both cannot be *the* SDKs. Needs a disambiguating ADR (suggested: “portal client” vs “agent SDK”) before M1 codegen freezes names. | **Open — ADR required** |
| C3 | **Go scope.** Thesis names TS/Py SDKs; README canonical table adds a Go proof client on a placeholder module host. This vision treats Go as proof-only (§1.1). Promoting Go to a supported SDK, or fixing the module host, needs an ADR (`08-compat-policy.md`). | Flagged; proof-only until ADR |
| C4 | **Budget units.** Hierarchical budgets read naturally in dollars in docs examples, but ADR-0009 requires minor-unit integers at the ledger boundary. `05-api-design.md` must show the conversion seam explicitly; no float money anywhere (P5). | Binding rule stated; ergonomics TBD in `05-api-design.md` |
| C5 | **Run-state migration.** New Runtime v2 states + `waiting_approval → waiting_input` alias are, per README, a `04-semantics.md`/ADR decision. This vision uses canonical `waiting_input` and flags the alias window as undecided. Rung claims in §5 assume the extended enum exists. | Open — `04-semantics.md` + ADR |
| C6 | **“Zero compute sleep” vs current runtime.** Today’s executor (`apps/api/src/runtime`, PROGRESS M7) is an approval-pause/resume loop, not a timer-scheduler host. O2 is a target requiring `history-store`/`timer-scheduler` (`02-architecture.md`); do not describe current runs as zero-compute sleeps. | Target only; no current claim |
| C7 | **Companion absence.** Per ADR-0011, if original Platform/UI/Portal prompts are later supplied, a diff pass against `docs/sdk/*` is required and divergences land as superseding ADRs. Until then, in-repo derivatives are the operative record. | Accepted (ADR-0011) |


---

## 10. Checkpoint 1 reconciliation notes (2026-12-09)

- **C2 (naming) resolved** by ADR-0012 (portal clients renamed
  `packages/portal-client-ts|py`, published names preserved).
- **C4 (budget units)** resolved: `amountMinor` + `currency` (USD-only in
  arp/1 SDK surface); decimal dollars in comments only (05 App.C).
- **C5 (state alias)** resolved by ADR-0013 (04 owns criteria/table).
- **C6 (zero-compute sleep)** restated precisely: zero *worker* compute and
  zero compute charges per parked run; lease/timer platform overhead is
  metered separately and never billed to parked runs (02 §13).
- **C8 (new — signing custody).** Portal roadmap D3 wording
  ("server-custodied Ed25519 keys") conflicts with portal 05 + ADR-0008
  (publisher-held/KMS, platform verifies). Publisher-held/KMS wins; roadmap
  correction tracked as portal erratum (02 §13).
- **Metrics:** TTFA ≤15min stands as a *target*, ratification owner = M2
  usability study (01 OQ-16 stays number-free by design); sleep-efficiency
  counter defined in 07 excludes lease/timer-scan compute.
- **P13 dogfood criterion clarified:** parity-fail fallback (old executor
  stays) = *migration failure, production-safe*; success = parity cutover.
  Both statements now coexist without contradiction.
