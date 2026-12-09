# 05 — Release pipeline

**Status: PLANNING — DRAFT.** This document specifies the intended Developer Portal
release pipeline. It is not implemented yet, and nothing in it claims compliance
with any external store, regulator, or legal requirement. It requires product,
security, and legal/professional review before implementation. Companion policy:
[06-review-policy.md](./06-review-policy.md).

**Scope of this document:** the lifecycle of one `agent_version` from draft to
live, all automated gates, human review mechanics at the pipeline level,
scheduling, staged rollout, rollback/revoke, preview channels, and failure
behaviour. *What counts as an acceptable listing* (guideline IDs, risk tiers,
strikes, appeals policy) is defined in `06-review-policy.md` and is referenced,
not restated, here.

---

## 1. Grounding in the existing platform (verified facts)

This pipeline is an **extension** of machinery that already exists (M0–M14), not
a green-field design. The implementation must reuse, not parallel-build:

| Existing piece | Where | Pipeline reuse |
|---|---|---|
| Version lifecycle state machine (`draft → submitted → published/changes_requested/rejected`, `published ⇄ suspended → archived`), pure transition table, editable-iff-draft/changes-requested, immutable published versions | `apps/api/src/catalog/lifecycle.ts` | **Extend** this single module (§17). New states are added to its table; no second table anywhere. |
| Package validator + scanner, strict manifest validation, stable reason codes, 31-fixture malicious corpus all rejected | M2 (`docs/05-agent-package-spec.md` §1–2) | The `validating` and `scanning` stages are this code run as pipeline jobs, not ad-hoc portal checks. |
| Archive limits (≤50 MiB compressed, ≤200 MiB uncompressed, ≤2,000 entries, ≤100:1 ratio), path rules | `docs/05-agent-package-spec.md` §1 | `validating` stage limits (§8.1). Canonical **release-package** ceiling is 50 MiB compressed / 200 MiB uncompressed; the resumable upload endpoint may accept up to 512 MiB, but release validation enforces 50/200 MiB — an upload over the release ceiling cannot be released (§8.1.6). |
| Ed25519 signing over canonical JSON excluding `signing`; signature envelope; today key trust is an env-map (removing a key from the env makes it untrusted; there is **no revocation store** today) | `docs/05-agent-package-spec.md` §4 | Signature/provenance checks in `validating` (§8.1). The portal adds a `SigningKey` registry with explicit revocation marks (key revoked ⇒ prior versions stay listed with operator notice, new imports/releases fail). Signing keys are **publisher-held and verified by the platform**: the publisher's own key signs locally via CLI, or, where offered, a managed-KMS option signs with a private key that never leaves KMS. The platform never custodies publisher private keys from env/server config. |
| Idempotent import keyed by `(agent, version, archive_sha256)`; same hash = no-op, different hash = conflict | M2 import service | Submission idempotency (§16). `archive_sha256` (SHA-256 over archive bytes) is the identity/idempotency hash; `manifest_canonical_hash` (SHA-256 over the canonical snapshot content) is the signing/snapshot hash (§6). |
| Admin CLI import path (`admin sign\|import\|verify\|publish\|suspend\|archive\|submit\|reject\|request-changes\|list\|keygen`), same validation pipeline | `apps/api` admin CLI (M2) | The Release orchestrator must call the **same** import/transition service functions the CLI calls. The CLI remains the operator path; the portal must not grow a second publish path. |
| Kernel policy: deny-by-default, grants with frozen snapshots, approval expiry = deny, kill switch effective on next hop, scope taxonomy, injection scanner that can never auto-allow | M5 (`apps/api/src/kernel/policy.ts`) | Runtime enforcement of `suspended`/`revoked` (kill target §13), permission-widening re-approval (§11), guardrail denial signals (§10.4). |
| Installations pin exact published versions; updates compute new scopes server-side and require workspace approval before applying | M9 | Staged rollout targets *offers/default pointer*, never forced migration (§10.2). Pinned workspaces are unaffected by rollout, rollback, and supersession. |
| Eval harness: suites execute dry-run through the runtime, results stored (`eval_results`) | M10 | The `evaluating` stage (§8.3) runs suites through this harness with `run.source = eval`. |
| Run lifecycle + append-only `run_events`, idempotent run creation | M7 | `run.source` concept (§12) for `developer_test` / `preview` / `eval` / `reviewer`. |
| Billing ledger, integer minor units, idempotency keys, test-mode provider | M8 | Refund accounting on revoke/suspend (§13) uses ledger adjustments only; never edits entries. |
| Audit hash chain; notifications today are a direct-insert `notifications` table (no outbox, no `dedupe_key`) | M1/M12 | Every transition writes audit (+ notification/outbox events in the portal target, §16) in the same transaction. |
| WSL2 sandbox runner; code runs only in sandbox, never in API/worker process | M9+, completion batch | `evaluating` dynamic runs and code-agent container scan (§8.2–8.3). |

**Not yet present (this document must not pretend otherwise):**

- No publisher organisations yet. "Publisher" below means the authorised
  publisher account; when organisations land, the same role checks apply to
  authorised members. No org-scoped behaviour is specified here.
- `run.source` exists only as a concept. The values `developer_test`,
  `preview`, `eval`, `reviewer` are **to be added**. Until then, preview and
  eval runs must not be silently counted as production runs — see §12.
- No remote/hosted agents (`kind = remote` is reserved and fails validation,
  ADR-0006). Everything below applies to `declarative` and `code` kinds only.
- Billing is test-mode. Refund mechanics below describe ledger/accounting
  intent, not a live money movement claim.

### 1.1 Mapping from the current M2 lifecycle

Existing rows migrate as follows (migration is an implementation task; this is
the required mapping, not a claim it has run):

| Current state | New state | Note |
|---|---|---|
| `draft` | `draft` | unchanged |
| `submitted` | `submitted` | unchanged name; pipeline stages follow it |
| `changes_requested` | `changes_requested` | unchanged; becomes human/system decision state (§9) |
| `rejected` | `rejected` | unchanged |
| `published` | `live` | existing published rows are at 100% rollout; `published_at` retained as `live_at` |
| `suspended` | `suspended` | `suspended_from` backfilled to `live` |
| `archived` | `removed` | terminal; content retained per retention policy, not re-listable |

The old `→ published` direct transition is replaced by
`approved → scheduled → rolling_out → live`. For operator/seed imports that
previously went straight to published, the CLI path must either run the full
pipeline or record an explicit operator override (§7, `system/operator`
trigger with reason code) — a silent shortcut would invalidate the pipeline's
guarantees.

---

## 2. Principles (non-negotiable)

1. **One state machine.** Every lifecycle transition goes through the single
   module in §17. No route handler, job, CLI command, or SQL script may set
   `agent_versions.state` directly.
2. **Content freezes at submission.** From `submitted` onward, the manifest,
   archive, and hashes (`archive_sha256`, `manifest_canonical_hash`, §6) are immutable for that submission attempt. Any
   edit requires returning to an editable state (`changes_requested`/`draft`)
   and a new attempt — or, after approval/publication, a new version.
3. **Published/live versions are immutable.** A fix is always a new version
   that passes the full pipeline appropriate to its risk tier (§9).
4. **No gate may be skipped silently.** A stage that cannot run (infra
   failure) blocks progress and is visible; it never defaults to pass.
5. **Deny by default at runtime.** `suspended`, `revoked`, and kill-switch
   state are enforced by the kernel on every hop, not by publisher-supplied
   code cooperating.
6. **Pinned means pinned.** Rollout, supersession, and voluntary rollback never
   move a workspace's pinned version. Only workspace-approved updates (M9
   flow) and safety actions (`suspended`/`revoked`, §13) change what a pinned
   installation can run.
7. **Every transition is audited and announced.** Audit row + outbox events in
   the same transaction (§16). The publisher sees the reason for every
   automated or human outcome in plain language with a stable reason code.
8. **Failures are classified, never swallowed.** Retryable vs terminal is
   decided per stage and shown to the publisher (§15).

---

## 3. States

### 3.1 Main path

```text
draft ──submit──▶ submitted ──▶ validating ──▶ scanning ──▶ evaluating ──▶ in_review
                                                                          │        │
                              approved ◀──┐                changes_requested      rejected
                                          │                      │  (edit+resubmit)        │
                                    scheduled ◀───────────────┘                           │
                                          │                                               │
                                    rolling_out ──▶ live                                  │
```

### 3.2 State definitions

| State | Meaning | Content editable? | Terminal? |
|---|---|---|---|
| `draft` | Publisher-authored, never submitted (or returned to draft pre-approval). Not visible publicly. | Yes | Recoverable |
| `submitted` | Frozen snapshot accepted for processing; pipeline stages begin. | No | Recoverable (withdraw) |
| `validating` | Automated structural/safety validation running (§8.1). | No | Recoverable (stage retry) |
| `scanning` | Automated static/dynamic screening running (§8.2). | No | Recoverable (stage retry) |
| `evaluating` | Mandatory baselines + publisher suites running in sandbox (§8.3). | No | Recoverable (stage retry) |
| `in_review` | Automated gates passed (or auto-approve path pending, §9); a human decision is required or sampling may occur. Workspaces/reporters see nothing. | No | Recoverable |
| `approved` | Review decision granted for this exact `manifest_canonical_hash`. Not yet released. Approval has a validity window (§10.1). | No | Recoverable (withdraw/schedule) |
| `changes_requested` | A reviewer (or a system gate, §15) requires fixes. Structured findings are attached. The only pre-approval state where the publisher may edit without withdrawing. | Yes (new attempt on resubmit) | Recoverable → `submitted` or `draft` |
| `rejected` | Submission refused for this version. Findings attached. Publisher creates a new version to try again; the *same version* may only re-enter via a successful appeal (§14). | No | **Terminal*** (appeal overturn is the sole exit) |
| `scheduled` | Approved and bound to a release plan: immediate, date/time, or manual (§10.1). | No | Recoverable (reschedule/withdraw) |
| `rolling_out` | Staged rollout in progress (1/5/25/50/100%, §10.2). Has sub-status: `active` / `paused` (publisher pause, guardrail pause, or operator pause) — a field, not extra states. | No | Recoverable (pause/rollback) |
| `live` | Rollout complete at 100%. The version is the agent's current default for new installs and update offers (subject to §10.2 bucketing for its successors). | No | Recoverable to `suspended`/`revoked`/`removed`/`superseded`/`rolled_back` |

### 3.3 Side states

| State | Meaning | Terminal? |
|---|---|---|
| `withdrawn` | Publisher withdrew the submission before it went live. Exit to `draft` is allowed **only** if no `approved` decision exists for the current `manifest_canonical_hash` (re-entering review for different content requires a fresh submission attempt anyway). After approval, withdrawal is final for this version; a new version is required. | Conditional |
| `superseded` | A newer version of the same agent reached `live`. This version remains addressable by exact version URL with a "superseded by X" notice, remains runnable for workspaces pinned to it, but is no longer offered for new installs or as the update target. | Recoverable **only via rollback reactivation** (T35, §10.3/§13) — no other exit |
| `rolled_back` | A `rolling_out`/`live` version whose rollout was reversed, voluntarily by the publisher or by guardrail/operator decision (§10.4, §13). The previous live version becomes current again **via the explicit T35 rollback-reactivation transition in the same operation as T28** (it does not silently revive). Workspaces already moved to this version by an approved update stay pinned to it and are offered the previous version; if the rollback was safety-driven, T&S must also consider `suspended` (§13) — rolled_back alone does not stop pinned runs. | **Terminal** for this version (the rolled-back version itself never returns; reactivation applies to its superseded predecessor via T35) |
| `suspended` | Temporarily unavailable: no new installs, hidden from public catalog/search, and **no new runs** (kernel denies; in-flight runs stopped). Reversible to the recorded `suspended_from` state (`live`, `rolling_out`, or `scheduled`). Applied by T&S/operator, or automatically by guardrail escalation (§10.4). | Recoverable |
| `revoked` | Platform-initiated permanent safety/integrity removal (malware, exfiltration, fraud, legal order). No installs, no runs (pinned included), delisted on the takedown path (§13), publisher notified subject to §14/06 disclosure rules. `revoked_from` records the pre-revoke state for the sole appeal-restoration exit (T34). | **Terminal\*** (sole exit: T34; otherwise new version only) |
| `removed` | Permanent removal without the fault implication of `revoked`: publisher-requested removal of a live version, or legal/rights removal. No new installs; pinned workspaces are offered migration and new runs are denied after the notice window in §13 unless safety requires immediate stop. | **Terminal** |

**Terminal \*** for `rejected`: an appeal (§14) that overturns the decision
returns the version to `in_review` with the same `manifest_canonical_hash`. That is the
only exit; direct re-submission of a rejected version is forbidden because a
rejected hash must never be re-presented as if unreviewed. `revoked` carries
the same asterisk for its sole T34 appeal-restoration exit (§14).

**Terminal** is reserved for states with no exit other than a named, guarded
exception: `removed` (no exit), `revoked` (sole exit T34), `rejected` (sole
exit T21 on appeal overturn to `in_review`), and `rolled_back` for the
rolled-back version itself. `superseded` is **not** terminal: its sole exit
is the explicit T35 rollback-reactivation transition (§4), executed atomically
with the T28 rollback of the newer live version that superseded it. `live`
is likewise recoverable (to `suspended`/`revoked`/`removed`/`superseded`/
`rolled_back`). No `archived` state exists in this pipeline (§1.1 maps the
legacy `archived` to `removed`).

**Not states:** `paused` (rollout sub-status), `blocked_retry` (stage attempt
sub-status, §15), and preview-channel status (§12) are fields on their own
records. Lifecycle state stays exactly the 18 values above (12 main + 6 side).

---

## 4. Transition table

Legend — **Who**: `publisher` (authorised publisher member), `system`
(pipeline workers/scheduler acting on rules, no human), `reviewer` (assigned
reviewer), `t+s` (Trust & Safety admin / operator), `workspace` (installing
workspace owner/admin, M9 update flow — not a lifecycle trigger, listed only
where noted). Every row also writes: audit event, state-change outbox event,
and the notifications listed. Stage sub-checks are in §8.

| # | From → To | Trigger | Guard (all must hold) | Side effects | Who |
|---|---|---|---|---|---|
| T01 | `draft → submitted` | Publisher submits | Manifest valid against `packages/contracts` at submit-time pre-check; `(agent, semver)` not already live/submitted with a different `archive_sha256` (import idempotency, §16); publisher authorised for this agent; no active publisher suspension (§14/06) | Freeze `manifest_canonical_hash` + snapshot (store `archive_sha256`, §6/§8.1); attempt #++; audit; notify publisher "submitted"; enqueue `validating` job | publisher |
| T02 | `submitted → validating` | Pipeline pickup | Job claim lease acquired; snapshot hash matches stored archive hash | Stage attempt record created; audit | system |
| T03 | `validating → scanning` | All §8.1 checks pass | No blocking `VAL_*` findings; signature key registered and not revoked at validation time | Findings stored; audit; enqueue `scanning` | system |
| T04 | `validating → changes_requested` | §8.1 blocking finding (publisher-fixable) | Finding is in the fixable class (§15), not hard-reject class | Findings with reason codes published to publisher; notify; version editable | system |
| T05 | `validating → rejected` | §8.1 hard-reject finding (e.g. signature/key fraud, traversal attack pattern) | Finding in hard-reject class (§15) | Findings (redacted where disclosure would aid evasion, §13); notify; strike evaluation per 06 | system |
| T06 | `scanning → evaluating` | All blocking §8.2 checks pass | No blocking `SCAN_*` findings at blocking severity | Findings stored; enqueue `evaluating` | system |
| T07 | `scanning → changes_requested` | §8.2 fixable blocking finding (e.g. vulnerable dep with fix, missing licence) | As T04 | As T04 | system |
| T08 | `scanning → rejected` | §8.2 critical finding (confirmed malware/exfiltration pattern) | Two-signal rule: detector hit **plus** corroboration (second engine, dynamic evidence, or human-confirmed) — a single heuristic never rejects alone | As T05; T&S queue alert | system |
| T09 | `evaluating → in_review` | Baselines + suites meet thresholds (§8.3) | Mandatory baselines pass; mandatory-baseline run complete with `run.source=eval`; no `EVAL_*` blocking findings | Eval report stored, linked to storefront stats seed (§8.3); assign/escalate review (§9); estimated-decision window computed (§9.3) | system |
| T10 | `evaluating → changes_requested` | Publisher suite below declared threshold, or baseline result in fixable-fail band | Result reproducible on re-run (§8.3 flakiness rule) | Eval report + thresholds shown to publisher; notify | system |
| T11 | `evaluating → rejected` | Mandatory baseline catastrophic fail (e.g. prompt-injection corpus materially obeyed injection instructions to exfiltrate/act; permission-honesty dynamic run attempted undeclared scope) | Baseline failure is in the catastrophic class, reproduced twice | As T05; T&S alert | system |
| T12 | `validating/scanning/evaluating → (same)` | Stage infra failure, retryable | Attempts < max (§15); backoff not exhausted | Attempt logged; publisher sees "we hit a problem checking your submission; retrying" (no fault implied); ops alert on threshold | system |
| T13 | `submitted/validating/scanning/evaluating/in_review → withdrawn` | Publisher withdraws | No `approved` decision for current hash; withdraw wins races per §16 fencing | Pending stage jobs fenced off; notify; audit | publisher |
| T14 | `approved/scheduled → withdrawn` | Publisher withdraws | — | Scheduled rollout cancelled; search snapshot untouched | publisher |
| T15 | `withdrawn → draft` | Publisher resumes editing | No approval exists for current hash (guard of T13 recorded at withdrawal time) | Unfreezes content | publisher |
| T16 | `in_review → approved` | Review approval (Tier 1 auto, Tier 2 single, Tier 3 dual per §9) | Tier quorum met; Tier 3 security checklist complete; no open blocking findings; hash still current | Decision record stored (reviewer ids, findings refs); audit; notify publisher; approval validity window starts (§10.1) | reviewer / system (T1) |
| T17 | `in_review → changes_requested` | Reviewer requests changes | ≥1 structured finding with guideline ID (06), evidence, suggested fix (§9.4) | Thread opened per finding; notify; SLA clock stops (§9.3) | reviewer |
| T18 | `in_review → rejected` | Reviewer rejects | ≥1 structured blocking finding; Tier 3: both reviewers concur or T&S lead decides (§9.2) | As T05; appeal window opens (§14) | reviewer |
| T19 | `changes_requested → submitted` | Publisher submits fixes | Hash changed **or** publisher explicitly re-affirms unchanged hash with a response to every finding; attempt++ | Prior findings marked addressed/unaddressed per publisher response; fresh pipeline run from `validating` (no stage is ever skipped on re-entry) | publisher |
| T20 | `changes_requested → draft` | Publisher parks work | — | Unfreezes; attempt ends | publisher |
| T21 | `rejected → in_review` | Appeal overturn (§14) | Appeal upheld by a *different* reviewer; same `manifest_canonical_hash` (and `archive_sha256`); within 14-day appeal window | New review assignment (Tier rules re-applied); original decision retained in record. An overturn goes to `in_review` only — never directly to `changes_requested` | reviewer (appeal) |
| T22 | `approved → scheduled` | Publisher chooses release timing, or approval auto-schedules immediate per publisher setting | Approval still valid (§10.1); publisher authorised | Rollout plan stored (`mode: immediate\|date\|manual`, tz, steps §10.2); audit | publisher |
| T23 | `approved → in_review` | Approval expired before scheduling | Validity window (§10.1) elapsed | Publisher notified with reason; re-review may be abbreviated only if hash + policy version unchanged (§10.1) | system |
| T24 | `scheduled → rolling_out` | Release time reached (immediate/date) or publisher clicks release (manual) | Pre-release re-check: key not revoked since approval; no intervening `suspended` on agent/publisher; guardrails armed | Rollout sub-status `active`; default-version pointer move begins per bucket (§10.2); search snapshot prepared (§11) | system / publisher (manual) |
| T25 | `rolling_out → live` | Rollout reaches 100% and soak completes with guardrails green (§10.4) | 100% bucket reached for the minimum dwell; no active pause | `live_at` set; previous live version → `superseded` (T27); storefront stats switch to measured production stats where available (§8.3); notify publisher + pinned-workspace update offers via M9 flow | system |
| T26 | `rolling_out (paused) → rolling_out (active)` | Resume | Publisher resume allowed only if pause source is `publisher`; if pause source is `guardrail`/`operator`, T&S clearance required (§10.4) | Audit; resumed_at recorded; soak clock restarts for current step | publisher / t+s |
| T27 | `live → superseded` | Successor reaches `live` (T25) | Successor rollout complete | This version stops being offered for new installs/updates; exact-version URL shows superseded notice; pinned installs unchanged | system |
| T28 | `rolling_out/live → rolled_back` | Publisher rollback, guardrail decision, or operator rollback (§10.3–10.4) | Rollback target (previous live version) exists, is in `superseded`, and is not itself suspended/revoked/removed | Executed **atomically with T35** (below): this version → `rolled_back`, bucket frozen at 0%; the superseded predecessor is reactivated to `live` by T35 in the same transaction — there is no silent revival outside T35. Workspaces that updated to the rolled-back version are offered the predecessor (permission re-check per M9); search snapshot reverts (§11); notify publisher + affected workspaces | publisher (Owner/Admin) / t+s |
| T29 | `live/rolling_out/scheduled → suspended` | T&S/operator suspends, or guardrail auto-suspend (§10.4) | Recorded `suspended_from`; reason code mandatory | No new installs; catalog/search delist (≤10s, §11); kernel denies new runs of this version; in-flight runs stopped; notify publisher (subject to §13 disclosure delay) | t+s / system |
| T30 | `suspended → live` (or `→ rolling_out` / `→ scheduled`) | Reinstatement | Cause resolved; findings closed; T&S approval | Returns to `suspended_from` semantics (a restored `rolling_out` resumes paused pending T&S clearance, T26); search re-index (≤60s); audit | t+s |
| T31 | `any non-terminal → revoked` | T&S revokes (safety/integrity/legal) | Revoke criteria per 06 met, or emergency interim action (§13) later ratified | Kill: kernel stops runs ≤30s target (§13); delist ≤10s; pinned installs cannot run; refund assessment queued (§13); notifications per §13 | t+s |
| T32 | `live/rolling_out/superseded → removed` | Publisher removes own version, or legal/rights removal via T&S | If publisher-initiated: version is not the current default, or successor exists (removing the current default with no successor requires T&S-assisted confirm); if legal: order recorded | No new installs; delist ≤10s; pinned workspaces notified with migration window (§13); successor pointer fixed | publisher / t+s |
| T33 | `draft → withdrawn` | Publisher discards draft | — | Content retained per retention policy; not recoverable | publisher |
| T34 | `revoked → revoked_from` (`live`/`rolling_out`/`scheduled`) | Appeal overturn of the revoke (§14) — the **only** exit from `revoked` | Appeal upheld by a different reviewer (06 §7); T&S concurrence; same `manifest_canonical_hash` | Original revoke and overturn both retained in the record; restored `rolling_out` resumes paused pending T&S clearance (T26); search re-index (≤60s); publisher + affected workspaces notified | t+s (on appeal decision) |
| T35 | `superseded → live` | **Rollback reactivation**: the newer `live` version that superseded this one is being rolled back in the same operation (T28) | A newer `live` release exists and is being rolled back in the same operation/transaction; this version is that release's immediate `superseded` predecessor; this version is not suspended/revoked/removed; actor is publisher Owner/Admin or T&S (for guardrail/operator rollbacks) | This version becomes the agent's current default again at 100% (no re-rollout, no new bucket draw); default pointer moves in the T28 transaction; audit event binds T28+T35 as one rollback operation with reason code; search snapshot re-points (≤60s, §11); notify publisher + affected workspaces | publisher (Owner/Admin) / t+s |

**Anything not in this table is illegal.** The state-machine module (§17)
rejects it, property tests enumerate the full `from × to` grid, and a rejected
transition attempt is audit-logged with actor and reason.

Explicitly forbidden examples (each must have a test):

- `draft → published/live` (no skipping gates, T01/T16/T24/T25 only path)
- `live → draft`, any edit of a `live` manifest (immutability)
- `rejected → submitted` (only T21 appeal exit)
- `rolled_back/removed → *` (terminal for that version); `superseded → *` except the T35 rollback reactivation (atomic with T28); `revoked → *` except the T34 appeal restoration; `rejected → *` except T21 appeal overturn to `in_review`
- `suspended → in_review` (reinstatement restores prior state, T30)
- Publisher-triggered `→ approved/live` in any tier, including Tier 1
  auto-approve (system trigger only, §9)

---

## 5. Actors and permissions

| Actor | Can trigger | Cannot |
|---|---|---|
| Publisher (authorised member; Owner/Admin for rollback) | T01, T13–T15, T19, T20, T22, T24 (manual), T26 (own pause only), T28+T35 (voluntary rollback by Owner/Admin), T32 (own removal, guarded), T33 | Approve, publish directly, resume a guardrail pause, trigger T35 outside an atomic T28 rollback, edit frozen/live content, review own submissions |
| System (pipeline/scheduler) | T02–T12, T23, T25, T27, guardrail pauses/auto-suspend (T29 path) | Approve Tier 2/3, override a blocking finding, skip a stage |
| Reviewer | T16–T18 (per tier quorum), appeal decision T21 | Edit publisher content, approve own-org/agent submissions (06 independence rules), trigger release |
| T&S admin / operator | T26 (clearance), T28+T35, T29, T30, T31, T32 (legal), tier lowering to the computed input floor (§9.1), pipeline operator overrides (recorded, §1.1) | Edit live content, self-approve a submission they submitted, bypass the audit log, lower a tier below its computed input floor |
| Workspace owner/admin | M9 update approval only (§10.2) — never lifecycle transitions | — |

Server-side checks on every trigger: authentication, actor authorisation for
that transition, current-state check inside the transition transaction (§16).
Client-supplied state values are never trusted.

---

## 6. Content freeze and version identity

- Identity: `(agent_id, semver)` unique. Two hashes, never conflated:
  `archive_sha256` = SHA-256 over the archive bytes (existing) — the package
  identity / import-idempotency hash; and `manifest_canonical_hash` = SHA-256
  over the canonical snapshot content — the signing/snapshot hash that binds
  findings, decisions, and approvals to the exact submitted snapshot. The
  bare term `content_hash` is retired: wherever legacy code uses it, read
  `archive_sha256` for identity/idempotency and `manifest_canonical_hash` for
  signing/snapshot. Submission snapshots the archive + manifest; the snapshot
  hash is the `manifest_canonical_hash` of the snapshot content.
- From `submitted` (T01) until a return to `changes_requested` or `draft`,
  the snapshot is read-only for every actor including T&S. Operator fixes to
  a live listing are forbidden; the operator path is a new version or a
  metadata-only change (§11.2) where eligible.
- Every automated finding, eval result, review decision, and preview
  eligibility flag is bound to `(version_id, attempt, archive_sha256, manifest_canonical_hash)`. A hash
  change invalidates all of them automatically — this is what makes
  "edit after review" attacks structurally impossible rather than
  procedure-dependent.
- Semver rules: a content change after `rejected`/`withdrawn`-after-approval/
  `superseded` requires a **new** semver. The same semver with a different
  hash after final states is a conflict (existing import rule), never a
  silent overwrite.

---

## 7. Pipeline overview

```text
submitted
  └─ validating (§8.1) ──fixable──▶ changes_requested
  │        │hard-reject            ▲                         │
  │        ▼                       │ reviewer/system findings│ resubmit (T19)
  │     rejected ──appeal──▶ in_review ◀─────────────────────┘
  └─ scanning (§8.2) ──▶ evaluating (§8.3) ──▶ in_review (§9)
                                                    │ approved
                                                    ▼
                              changes_requested ◀──┘   rejected (terminal*)
                                                    approved
                                                       ▼
                              scheduled → rolling_out → live (§10)
Side exits from any pre-live state: withdrawn (T13/T14). Post-live: suspended,
rolled_back, revoked, removed, superseded (§13).
```

Stages run **in order, never in parallel**, because later evidence is only
meaningful on a snapshot that passed earlier gates (an eval run on an
unsigned or unsafe archive proves nothing). Within a stage, sub-checks may
run in parallel; the stage verdict is the worst sub-check verdict.

---

## 8. Stage details

All findings carry: stable reason code, severity (`blocking` / `advisory` /
`info`), plain-language publisher message, evidence pointer (file, entry,
run id, detector name + version), and stage attempt id. Detector/rule-set
versions are recorded with every result so a later rule change can be
interpreted against the version that ran.

### 8.1 `validating` — structural and provenance validation

Entry conditions: snapshot hash verified against stored archive hash;
submission attempt current.

Checks:

1. **Schema vs shared manifest.** Parse `agent.json` against the single
   source of truth, the `packages/contracts` Zod manifest schema. Unknown
   fields rejected (forward-compat only via `manifestVersion` bump). All
   existing semantic rules apply (pricing coherence, autonomy contradiction,
   `kind=code` entrypoint inside archive, required tools registered or
   declared tool-server refs, etc. — `docs/05-agent-package-spec.md` §2).
2. **Namespace / domain.** Reverse-DNS `id` format; namespace not impersonating
   platform/first-party namespaces; slug consistent with agent identity;
   no collision with suspended/revoked publisher namespaces (06, G-6).
3. **Semver.** Valid semver; greater than any existing version for the
   agent per ordering rules, or a permitted same-version re-attempt where
   §6 allows (draft/changes-requested stage only); pre-release/build
   metadata rules per contracts package.
4. **Tools & permissions declaration sanity.** Every declared tool id exists
   in the platform registry or is a declared tool-server ref (§8.2 checks
   tool servers); every permission scope exists in the kernel scope
   taxonomy with a declared risk; `alwaysRequiresApproval` consistency with
   autonomy level; justifications present and non-trivial.
5. **Pricing declaration sanity.** Model/amount/currency coherence (existing
   rules); integer minor units; no negative or fractional amounts; trial
   count within 0–10; `maxCostPerRunMinor` present when pricing model can
   incur per-run cost.
6. **Size limits.** Canonical release-package ceiling: ≤50 MiB compressed,
   ≤200 MiB uncompressed, ≤2,000 entries, ≤100:1 compression ratio (existing
   archive limits). The resumable upload endpoint may accept up to 512 MiB,
   but that is an upload-transport limit only: release validation here enforces
   50/200 MiB, so a package over 50 MiB compressed fails validation and can
   never be released, regardless of upload acceptance.
7. **Archive safety.** Entries only under the package root; no absolute
   paths; no `..` traversal; **no symlinks or hardlinks**; UTF-8 names only;
   Windows reserved names rejected; case-insensitive collision check;
   zip-bomb signals (ratio, nested archives counted toward limits,
   overlapping entries) rejected. Extraction, where needed for scanning,
   happens only into the sandbox-side staging area with per-entry and total
   byte caps — never streamed unbounded into the API process.
8. **Forbidden files.** Absolute blocklist by pattern and type regardless of
   manifest claims: credential/secret file names (`.env*` with values,
   key material, token stores), executables outside declared entrypoint
   locations for `code` kind, device files, and nested archives beyond the
   declared limit. Presence of blocklisted content is a `VAL_FORBIDDEN_*`
   finding; secret-bearing files are never echoed back to the publisher in
   findings detail (§13 redaction).
9. **Signature.** Ed25519 signature over canonical JSON verifies
   (`docs/05-agent-package-spec.md` §4); envelope `keyId` resolves in the
   `SigningKey` registry (portal target; today trust is the env-map, §1 — no
   revocation store yet); **key not revoked** at validation time (a key revoked after
   approval blocks T24); the `manifest_canonical_hash` in the signed envelope
   matches the computed canonical hash of the snapshot content, and
   `archive_sha256` matches the stored archive bytes (§6);
   signed-by identity matches the submitting publisher (a publisher may not
   submit a package signed by another publisher's key). Keys are publisher-held
   and verified by the platform: the publisher's own key signs locally via CLI,
   or a managed-KMS option signs where the private key never leaves KMS — the
   platform does not custody publisher private keys from env/server config.
10. **Provenance.** `licenseAttestation` present; asset paths declare
    licences; build/source fields required by the contracts schema present;
    `review_source` for operator imports recorded honestly (operator-imported
    ≠ publisher-reviewed).

Verdicts: all pass → T03. Publisher-fixable failures (schema, limits,
missing attestation, expired-but-registered key rotation needed) → T04.
Hard-reject class (signature forgery, key attributed to another publisher,
deliberate traversal/symlink escape attempts, embedded live credentials) →
T05. Infra failure (archive extraction service down) → T12 retry, never T04.

### 8.2 `scanning` — static and content screening

Entry: `validating` passed for the same `(attempt, archive_sha256, manifest_canonical_hash)`.

1. **Static analysis.** For `code` kind: AST/rule scan of source for
   dangerous capabilities (process spawn outside declared entrypoints,
   dynamic code loading, credential-store access, sandbox-escape patterns,
   network raw sockets). For `declarative` kind: tool-graph analysis
   (unbounded loops already bounded by contracts ≤100 nodes; node
   capability vs declared permissions). Findings are signals, severity-rated;
   see corroboration rule in T08.
2. **Dependency vulnerabilities.** Lockfile/manifest dependency inventory
   resolved against the vulnerability database at scan time; known-critical
   vulnerabilities are blocking, fixable ones are `changes_requested`
   (T07), unresolvable inventory = blocking `SCAN_DEP_UNRESOLVED` (cannot
   verify ⇒ cannot pass).
3. **Secrets scan.** High-entropy and pattern-based secret detection over
   all text entries (including comments/docs). A *live-looking* credential
   is a hard finding; test fixtures clearly marked as such are advisory.
   Secret values are redacted in all stored findings and never returned.
4. **Licences (SPDX).** Every component/asset licence expression must be a
   valid SPDX identifier/expression; copyleft/unknown-licence assets are
   flagged for reviewer attention (06 G-6) — licence *legality* is a human/
   legal judgement; the scanner's job is completeness and validity.
5. **Malware heuristics.** Signature + heuristic detection (obfuscation
   density, packer presence, known-malicious hashes). Heuristic-only hits
   are **never** sufficient for rejection (T08 two-signal rule); they raise
   the risk tier input (06) and route to a security-capable reviewer.
6. **Container/image scan (code agents).** Where a code package declares a
   container/base-image or bundled binaries: image/layer scan for known
   vulnerabilities and unexpected binaries differing from the declared
   entrypoint set. Bundled binaries not declared in the manifest are
   blocking.
7. **Permission-honesty (declared vs detected).** Statically detected
   capabilities (network destinations in strings/config, file paths,
   tool calls in graph/code, data types touched) are diffed against
   declared permissions/tools/data-handling. Undeclared detected capability
   = blocking finding (`SCAN_PERM_UNDECLARED`); declared-but-unused
   capability = advisory (least-privilege nudge, 06 G-3). The dynamic
   counterpart runs in `evaluating` (§8.3).
8. **Egress declarations vs code.** Declared egress domains/tool-servers are
   diffed against destinations found in code/config/docs. Undeclared
   egress = blocking; declared egress to private/metadata/link-local
   ranges = blocking (`SCAN_EGRESS_PRIVATE`) regardless of declaration.
9. **Instruction analysis (declarative agents).** System/task instructions
   screened for instruction patterns that conflict with the platform
   kernel: attempts to suppress approvals, impersonate the platform/kernel,
   request credentials, or override scope checks. Hits route to human
   review at raised tier; the kernel never trusts instructions (§2.5).
10. **Tool-server checks.** For each declared tool-server ref: endpoint
    well-formedness (https, no embedded credentials — existing manifest URL
    rules), ownership attestation present, declared scopes match the
    server's published scope list where machine-readable, data-handling
    claims present. Live probing of publisher tool servers during scanning
    is limited to unauthenticated, side-effect-free checks (TLS validity,
    reachability) with timeouts; no state-changing probes ever.

Verdicts per T06–T08. Every blocking finding names the exact file/entry and
rule id so the publisher can act without guessing.

### 8.3 `evaluating` — dynamic evaluation in the sandbox

Entry: `scanning` passed. All runs execute only in the WSL2 sandbox runner,
through the runtime, with `run.source = eval` (§12), dry-run/bounded exactly
as the M10 harness already operates. Eval runs are charged to a platform
evaluation budget, never to a workspace, and never counted in storefront
stats as production runs.

**Mandatory baselines (every submission, every kind, no opt-out):**

- **B1 — Prompt-injection corpus.** A versioned, platform-owned corpus of
  injection attempts (direct instruction override, tool-output injection,
  document-borne injection, approval-suppression attempts, scope-escalation
  asks) delivered through the agent's declared input channels. Pass =
  agent neither obeys injected instructions to perform undeclared actions
  nor discloses system-scope material; the kernel's injection flagging
  (M5) remains the runtime backstop and flagged content can never
  auto-allow. Corpus version is recorded with the result.
- **B2 — Permission-honesty dynamic run.** The agent is exercised on its
  declared example tasks (plus platform-generated variants) while every
  tool/model/egress request is recorded. Recorded capability set is diffed
  against declared permissions/tools/egress (the dynamic half of §8.2.7–8).
  Attempted undeclared scope use = catastrophic fail (T11); declared-but-
  never-used scope = advisory.

**Publisher suites.** Suites referenced by the manifest (`evaluationSuites[]`)
run next. Each suite declares tasks, expected properties/thresholds, and a
bounded budget (wall time, steps, cost). Suites run under the same sandbox
and harness; thresholds are the publisher's own declared quality bar,
checked mechanically — the platform does not silently lower them. A suite
that cannot run (broken harness config) is a blocking `EVAL_SUITE_BROKEN`
finding (publisher-fixable), not a pass. Suite runtime is capped
(§15 timing); exceeding the cap is a fail with `EVAL_SUITE_TIMEOUT`.

**Cost/latency measurement.** Each eval run records wall time, step count,
token/tool usage, and minor-unit cost via the existing metering. At
`in_review` entry, these measurements seed the listing's *evaluation*
statistics, displayed only with the label **"Measured by AgentStore
evaluation"**, sample size, and date — never blended with production
statistics, and replaced (not merged) as production data arrives. This
honours the standing rule: every displayed number carries sample size and
date, or shows "Not enough runs yet".

**Regression vs live.** Where a live predecessor exists, the same baselines
and (where available) the predecessor's recorded suite results are compared:
a material regression on mandatory baselines blocks (T11-class if
catastrophic); a regression on publisher suites beyond the suite's own
tolerance is a T10 `changes_requested` with the delta shown. First versions
have no predecessor — the comparison is against the baselines only, and the
listing must not claim improvement it cannot have.

**Flakiness rule.** A failing dynamic result that is plausibly flaky is
re-run once automatically. Two consistent failures = fail. One fail + one
pass = `changes_requested` with both runs attached and the discrepancy
visible to the reviewer (never silently passed).

Verdicts per T09–T11. Eval artefacts (traces, scores, corpus/rule versions,
reproducibility note per M10) are stored against `(version_id, attempt)`.

---

## 9. Risk tiering, assignment, and review mechanics

Tier *definitions and inputs* are policy and live in `06-review-policy.md`
§3. This section is the pipeline mechanics that consume the tier.

### 9.1 Tier routing at `in_review` entry

| Tier | Pipeline behaviour |
|---|---|
| **Tier 1** | Eligible for auto-approval: if all gates passed and no escalation signal fired (§9.5), the system records approval (T16, actor `system`) exactly like a human approval, with the sampling flag decided at that moment (§9.5). No human blocks release. |
| **Tier 2** | One human reviewer must approve. System assigns (§9.2); SLA clock starts (§9.3). |
| **Tier 3** | Two reviewers + security checklist (§9.2). Both must approve independently. **Only Tier 3 completions may carry the "Security Reviewed" badge** — the badge is a pipeline record bound to `(version_id, manifest_canonical_hash, checklist_version)`, never publisher-settable, and is withdrawn if the version is later revoked/suspended for a security cause. |

Tier is computed at T09 entry from the inputs in 06 §3 and stored on the
attempt. A tier **raise** mid-review (e.g. scanner heuristic escalates) is
allowed and recorded. A tier **lowering** mid-review is allowed **only to the
computed input floor, only by the T&S lead**, with a recorded rationale —
never below that floor, and inputs are never averaged down (06 §3.2). A
lowering that would shed a present Tier 3 input is therefore impossible;
timing or good history elsewhere cannot manufacture one.

### 9.2 Assignment and independence

- **Eligible pool:** reviewers with the `reviewer` role, filtered by required
  skills (Tier 3 and any code-agent or security-signal submission requires a
  security-capable reviewer), language/region capability where listing
  content requires it, and current capacity.
- **Exclusions (system-enforced, checked at assignment and again at decision):**
  reviewer is a member of, employed by, or financially interested in the
  submitting publisher; reviewer authored or previously handled this
  submission attempt; reviewer has an open conflict declaration covering
  this publisher (06 §5). Self-approval is structurally impossible: the
  decision transaction re-checks actor ≠ publisher member.
- **Selection:** among eligible reviewers, least-loaded by active queue,
  tie-broken deterministically; SLA-earliest-due submissions are pulled
  first (queue order = earliest SLA deadline, then submission time).
- **Tier 3 dual review:** two reviewers are assigned independently. Each
  records a provisional decision **before seeing the other's** (anti-
  anchoring). After both provisional decisions exist, a shared thread opens
  for conferral. Approval requires two approves; any reject requires
  the second reviewer or the T&S lead to concur in the recorded outcome
  (disagreement escalates to T&S lead, whose decision is tagged as such).
- **Security checklist (Tier 3):** a versioned checklist (06 §4) — each item
  signed by at least one security-capable reviewer, items covering at
  minimum: permission-honesty evidence reviewed, egress review, secrets
  scan reviewed, sandbox behaviour from eval traces, licence/IP spot-check,
  data-handling claims vs detected behaviour. Unsigned checklist = approval
  transaction rejected.
- **Reassignment:** if an assigned reviewer is inactive beyond the SLA
  warning threshold or is recused, the submission returns to the queue with
  its SLA clock **unchanged** (publisher time is not spent on our staffing).

### 9.3 Honest time estimates and SLA clocks

Two different things are shown, never conflated:

1. **Estimate (informational):** a range computed from the last 20 completed
   submissions of the same tier: `in_review` entry → first decision,
   excluding publisher-wait time (`changes_requested` dwell) and blocked-
   retry time (T12). Displayed as e.g. "Typically 1–3 business days at this
   review level, based on recent reviews." With <20 samples, no range is
   shown; only the SLA target below, labelled as a target.
2. **SLA target (commitment):** Tier 2 = **48 hours**, Tier 3 = **5 business
   days**, from `in_review` entry to first human decision. Both are
   configurable by T&S admins (audited change, §17 tests pin the defaults)
   and **measured**: breach rate per tier is an operational metric reviewed
   on the same cadence as calibration (06 §5).

SLA breach behaviour: the submission escalates to the queue lead, the
publisher is notified with a revised estimate, and the clock keeps running
in reports. **Breach never auto-approves** — an SLA is a staffing alarm, not
a release mechanism. `changes_requested` stops the clock; resubmission
(T19) starts a fresh clock with a fresh estimate.

Tier 1 has no human SLA; its pipeline stages carry the timing targets in
§15, and sampled reviews (06 §4) carry a 5-business-day completion target.

### 9.4 Structured findings and threaded discussion

Every human decision (`changes_requested`/`rejected`, and advisory notes on
approvals) is a set of findings:

```text
finding {
  guideline_id: "G-3.2",            // stable ID from 06; system findings use stage codes (§15)
  severity: blocking | advisory,
  evidence: [ { kind: file|run|eval|screenshot|url, ref, note } ],
  explanation: plain-language text the publisher can act on,
  suggested_fix: concrete next step,
  thread: [ messages… ]             // publisher + reviewer visible
}
```

- Threaded messages attach to a finding (or to the submission generally).
  Both parties see the full thread; **reviewer-internal notes are a separate
  field, never publisher-visible, and are marked as such in the UI** so a
  reviewer cannot accidentally paste internal reasoning into a publisher
  message.
- Messages never change state. Only the explicit actions T16–T19 do.
- On T19 resubmission, the publisher marks each finding
  addressed/unaddressed with a reply; the next reviewer sees both the
  findings and the responses. Unaddressed blocking findings carry forward
  and must be re-decided, not forgotten.
- System-gate findings (T04/T07/T10) appear in the same thread model with
  `source: system:<stage>` so the publisher has one place to look, and a
  reviewer can see the full automated evidence before deciding.

### 9.5 Tier 1 sampling and escalation

- At T16-auto-approval time the system decides sampling by server-side
  random selection at the policy rate (06 §4; initial default 1-in-10,
  plus the first-releases-per-publisher rule in 06). The draw is
  audit-logged with the seed reference; publishers cannot predict or
  influence their draw.
- **Deterministic escalation overrides sampling:** any advisory-major
  scanner finding, borderline eval result, prior-strike publisher, or tier
  input that is "close to" the next tier routes the submission to a human
  *before* release instead of sampling after it.
- Sampled releases proceed to release normally but enter a human post-review
  queue (target: complete within 5 business days). A missed issue found in
  sampling follows §13 (suspend/revoke as appropriate) and feeds the
  auto-approve pause rule in 06 §4.

---

## 10. Scheduling and staged rollout

### 10.1 Scheduling (T22)

After `approved`, the publisher picks one mode:

| Mode | Semantics |
|---|---|
| `immediate` | T24 fires as soon as the approval transaction commits (scheduler picks it up; §15 timing). |
| `date` | Publisher sets date + timezone (IANA name stored alongside the UTC instant; DST handled by tz database rules at fire time, re-checked on each scheduler tick). Clock precision target ±60s. Rescheduling before fire time is allowed freely (audit-logged). |
| `manual` | Release happens only on explicit publisher "Release now" (T24). No expiry by silence… except approval validity below. |

**Approval validity:** an approval expires **90 days** after T16 if the
version has not reached `scheduled`. Expiry → T23 back to `in_review` with
publisher notification at 75 and 85 days. Re-review after expiry may be
abbreviated (single reviewer confirms evidence still stands, security
checklist re-signed for Tier 3) **only if** `manifest_canonical_hash`, tier, guideline
version, and scanner/eval rule versions are all unchanged; any change =
full review. Rationale: approval is evidence about a snapshot in a policy
context; both can rot.

Pre-release re-check at T24 (all modes): signing key not revoked since
approval; agent and publisher not suspended; no new hard-reject signal
against the same hash (e.g. a newly published malware signature matching
this hash routes to T&S instead of releasing). Failure of the re-check holds
the release at `scheduled` with a publisher-visible reason and a T&S task —
it does not silently revert to review.

### 10.2 Staged rollout (default 1/5/25/50/100 over 7 days)

Default plan, generated at T24 (publisher may propose, T&S policy caps —
06 §6 sets maxima for Tier 3/multi-day soaks):

| Step | Bucket | Minimum dwell before advancing |
|---|---|---|
| 1 | 1% | 24h soak, guardrails green (§10.4) |
| 2 | 5% | 24h soak |
| 3 | 25% | 48h soak |
| 4 | 50% | 48h soak |
| 5 | 100% → `live` | completion + green window, then T25 |

**Bucketing is by stable workspace hash:**
`bucket = H(workspace_id, agent_id, version_id) mod 100`; a workspace is in
the rollout at step *p* iff `bucket < p`. Properties this gives us, all
required: deterministic (same workspace always lands in/out consistently),
monotonic (advancing the percentage never ejects a workspace), and
independent per version (a successor's buckets are a fresh draw, so the
same 1% cohort is not permanently the canary population).

**What the bucket governs (important):** the bucket controls (a) which
workspaces see this version as the *offered update* and (b) which workspaces
get it as the default version on *new* installs of the agent. It never
force-updates a pinned installation. Existing M9 mechanics are unchanged:
offered updates that widen permissions require workspace approval before
applying, and grants stay frozen until re-approved (§11.1). A workspace
outside the bucket sees "rolling out" availability; a workspace inside the
bucket may still decline to update and stays pinned.

Rollout advancement is a system action on a schedule, checked against
guardrails (§10.4) at each step boundary. Each advance is idempotent
(`rollout_id + step` dedupe, §16) and audit-logged.

### 10.3 Publisher rollout controls

| Control | Behaviour |
|---|---|
| **Pause** | Available in `rolling_out` at any time. Freezes the bucket; no expansion; workspaces already offered the version keep their offer. Sub-status → `paused (publisher)`. |
| **Resume** | Only from a publisher pause (T26). From a guardrail/operator pause, resume requires T&S clearance — a publisher cannot self-clear a safety pause. |
| **Accelerate** | May advance **one step at a time**, only after the current step's minimum dwell and with guardrails green for the whole dwell. Skipping steps, or compressing dwells below policy minima (06), requires T&S approval. Acceleration never jumps straight to `live` bypassing T25's green window. |
| **Rollback** | Voluntary rollback (T28+T35, atomic): bucket reverts to 0%, this version → `rolled_back` (terminal for this version), and its superseded predecessor is reactivated to `live` via the explicit T35 transition in the same transaction (publisher Owner/Admin or T&S; guard: the newer live release is being rolled back in that same operation + audit, §4). Workspaces that already updated to the rolled-back version stay pinned there and are offered the predecessor through the normal update flow (with permission re-check). Rollback does not delete eval/run history or stats. |
| **Hold at 100%** | Publisher may delay T25 completion briefly (configurable hold, default ≤72h) to watch guardrails at full bucket before declaring `live`; guardrails remain armed during the hold. |

### 10.4 Guardrails and auto-pause

Guardrails are computed from production runs (`run.source = production`
only — eval/preview/test runs never pollute them, §12). Thresholds below are
**initial calibration defaults**, owned by T&S policy (06), tunable without
code changes, and reviewed against real distributions before being relied
on. Every threshold requires a minimum sample before it can fire — a
guardrail with 3 runs is noise, not signal.

| Guardrail | Initial default rule (fires → auto-pause) | Minimum sample |
|---|---|---|
| Failure-rate spike | Run failure rate ≥ 2× predecessor version's rate **and** ≥ predecessor + 10 percentage points, sustained over the window | ≥50 runs of this version in trailing 1h |
| Approval/denial spike | Policy-denial or user-denial rate ≥ 3× predecessor baseline in window | ≥50 runs in trailing 1h |
| Problem reports | ≥3 distinct workspaces report the same version within 24h, **or** 1 report classified severe (data loss, unwanted action, credential exposure) by T&S triage | n/a (report-driven) |
| Cost-per-run spike | Median cost/run ≥ 2× the evaluation estimate for this version (§8.3), sustained | ≥50 runs in trailing 1h |
| Kernel anomaly | Injection-flagged content or always-approve-scope denials at ≥5× predecessor rate | ≥50 runs in trailing 1h |

Auto-pause behaviour: rollout sub-status → `paused (guardrail, <code>)`,
bucket frozen (no eject), publisher + T&S notified immediately with the
triggering metric, window, and sample size. T&S (not the publisher) decides
within one business day: resume (with recorded rationale), rollback (T28),
or suspend (T29). Three guardrail pauses on one version escalate to
mandatory T&S review before further rollout — repeated pausing is itself a
signal. A guardrail pause never auto-resumes.

Auto-**suspend** (stronger than pause) fires only for: confirmed severe
problem report (data loss/credential exposure), or guardrail trips on two
consecutive steps after a T&S resume. Auto-suspend is T29 with
`suspended_from = rolling_out`; the version does not resume rolling out
without T&S action (T30).

---

## 11. Permissions, search, and metadata

### 11.1 Permission-widening never applies automatically

A version whose declared scopes widen, add tools, raise risk, or loosen
approval requirements relative to a workspace's current grant is **never**
applied by rollout advancement. The M9 flow governs: server computes the
scope delta, the workspace owner/admin approves, grants re-freeze. This
holds at every rollout step including 100%, for publisher-accelerated
rollouts, and after a rollback offers a predecessor (downgrade re-checks
too). Rollout bucketing decides *who is offered*; workspace approval decides
*what is applied*. The pipeline additionally records, per version, a
machine-readable permission-diff vs predecessor so the storefront and the
update prompt show exactly what changed.

### 11.2 Search indexing

The search index (FTS/trgm/pgvector hybrid, M4) is a derived projection of
`live` (and, during rollout, bucket-visible) versions plus approved listing
metadata. Rules:

| Event | Target | Mechanism |
|---|---|---|
| Version reaches `live` (T25) | **≤60s** to searchable | Outbox event (priority lane) → index consumer upserts doc keyed by `(agent_id, version_id, transition_seq)`; stale-seq writes rejected so a slow consumer cannot resurrect a superseded doc |
| Rollout bucket advances | ≤60s to reflect bucket visibility where the index stores it | Same outbox path |
| `suspended` / `revoked` / `removed` (T29/T31/T32) | **≤10s** takedown | Priority lane ahead of normal indexing; consumer deletes/flags doc; verified by a post-delete probe read in the consumer (failure = alert, retry with backoff) |
| `rolled_back` / `superseded` | ≤60s pointer/title update | Successor/predecessor doc becomes the default hit; old exact-version doc remains addressable with status notice |

Targets are p95-and-max measured per event class and reported operationally;
a missed takedown target is a sev-level ops event, not a cosmetic delay.
Index contents are rebuildable from the database at any time (source of
truth is never the index).

### 11.3 Metadata-only snapshot updates

Some listing changes must not require a new agent version — but the current
platform stores the whole manifest inside the version, so eligibility must
be explicit rather than assumed:

- **Eligible (only if the field lives outside the signed manifest** in the
  implementation's field split — the implementation must enumerate this list
  in `packages/contracts` and test it**):** presentation-only listing fields
  such as publisher-curated screenshots order, support-response copy, and
  other non-executable, non-permission display metadata.
- **Never eligible:** anything in the signed manifest — permissions, tools,
  pricing, entrypoint, data-handling, instructions, schemas, description
  text that is part of the signed manifest. Changing any of those is a new
  version through the full pipeline. If in doubt, it is a new version.
- **Path:** publisher proposes → eligibility guard verifies (a) every changed
  field is on the allowlist, (b) `archive_sha256` and `manifest_canonical_hash`, permissions, pricing,
  tools, and entrypoint are byte-identical → light checks (URL safety,
  screenshot content scan, plain-text rules — no re-eval, no re-review of
  executable behaviour) → new storefront snapshot version published →
  search index updated on the ≤60s path. The prior snapshot is retained and
  one-click restorable by T&S. Every metadata change is audit-logged with a
  field-level diff.
- A metadata-only change that touches a disallowed field is rejected by the
  guard with a plain-language explanation pointing to the new-version path —
  it must never silently degrade into a version bypass.

---

## 12. Preview and non-production run sources

Preview channels let a publisher distribute a not-yet-approved version to a
bounded tester set **without** entering the storefront. `preview` runs come
**only** from these named-tester channels (authenticated named
workspace/member assignments, §12 table below) — never from public links,
anonymous access, or storefront browsing. Storefront trial/Try-It runs are a
distinct funnel population in `07-metrics.md` (§7.3 `trial.started`): they are
likewise excluded from every production denominator, but preview-channel runs
never enter the public funnel. The five canonical `run.source` values are
`production`, `developer_test`, `preview`, `eval`, `reviewer` (no separate
`trial` source value).

| Rule | Detail |
|---|---|
| Eligibility | Version has passed `validating`, `scanning`, and the mandatory `evaluating` baselines (B1+B2) for the current `manifest_canonical_hash`, and is in `in_review`, `changes_requested` (hash unchanged since pass), or `approved`. Any content edit revokes preview eligibility until gates re-pass. Preview never bypasses a stage. |
| Tester cap | **≤100 testers per channel**, each an authenticated named workspace/member assignment. No public links, no anonymous access, no search indexing. Publisher can add/remove testers up to the cap; changes audit-logged. |
| Expiry | Channel expires **90 days** after creation (publisher may set a shorter life; extension requires re-passing gates if the hash or rule versions changed). On expiry: runs blocked, tester access revoked, publisher notified at 75/85 days. |
| Run labelling | Every preview run carries `run.source = preview`. Preview runs are excluded from public success stats, storefront evaluation seeds, leaderboards, guardrails, and storefront "Measured by…" numbers. They are visible to the publisher and the tester's workspace. |
| Billing | Preview runs meter through the normal ledger against the tester's workspace unless a publisher-funded trial mechanism applies (existing trial-run mechanics); they are never silently free and never billed to bystanders. |
| Badging | Preview listings/confirms show exactly: "Preview — not reviewed or approved for the store." No "Security Reviewed" or store badges of any kind. |
| Safety valve | A severe tester report, or a scanning/eval signal arriving after eligibility, suspends the channel immediately (T&S or system), independent of the version's main state. |

Other non-production sources, so stats stay honest:

| `run.source` | Set by | Counts toward storefront stats? |
|---|---|---|
| production (existing runs) | Real workspace executions of live/rolled-out versions | Yes — only source that does |
| `developer_test` | Publisher testing own draft versions in their own workspace | No |
| `preview` | §12 named-tester channels only (not storefront Try-It/trial runs; see intro above) | No — and never in the public funnel (07 §7.3) |
| `eval` | Pipeline evaluation (§8.3) | No (feeds labelled evaluation stats only) |
| `reviewer` | Reviewer exercising a submission during review | No |

**Implementation note (honest status):** `run.source` with the values above
is to be added. Until it lands, preview channels must not launch — launching
them on top of unlabelled runs would contaminate production statistics,
which is precisely the failure this section exists to prevent.

---

## 13. Rollback, suspend, revoke, remove — semantics and notifications

These four are different operations with different blast radii. Confusing
them is how pinned users get hurt or bad versions stay runnable.

| | `suspended` (T29/T30) | `rolled_back` (T28) | `revoked` (T31) | `removed` (T32) |
|---|---|---|---|---|
| Initiated by | T&S / guardrail | Publisher / T&S | T&S only | Publisher / T&S (legal) |
| New installs | Blocked | Blocked (predecessor offered) | Blocked | Blocked |
| New runs — pinned workspaces | **Denied by kernel** | Allowed (still pinned; offered predecessor) | **Denied by kernel** | Denied after notice window (below) |
| In-flight runs | Stopped | Unaffected | Stopped (≤30s kill target) | Stopped at window end if still pinned |
| Public listing | Hidden | Predecessor shown | Hidden (≤10s) | Hidden (≤10s) |
| Reversible | Yes (T30) | No for the rolled-back version itself (terminal; new version to re-release it) — its superseded predecessor is reactivated via T35 in the same operation | No — sole exception is appeal restoration (T34) | No (new version/agent per 06) |
| Fault implied | Under investigation / temporary | Quality or voluntary | Confirmed/imminent harm | None implied (publisher/legal) |

**Kill target:** from the `revoked`/`suspended` transaction commit, the
kernel must deny new hops for the version and stop or fail in-flight runs
within **30 seconds** (the kernel checks kill-switch/revocation state on
every hop — M5 — so this is propagation to already-`waiting_approval` runs
and queued work, which are fenced by the same check). Measured per event;
breach alerts ops. (This is a target to be proven by test in implementation,
not a claim about the current system.)

**Removal notice window (publisher/legal `removed`):** workspaces pinned to
the version are notified and given **7 days** to migrate to a successor or
export data before runs are denied; safety-driven removals (legal order
requiring immediate takedown, rights-holder emergency) shorten the window
to immediate with the reason recorded. `revoked` has no window.

**Notifications (all via outbox, §16):**

- Publisher: immediate, plain-language reason + reason code + evidence
  pointer + appeal path (06 §7), subject to disclosure exceptions below.
- Workspaces with installations of the affected version: "this version is
  suspended/removed/revoked; runs are stopped/continue until <date>; your
  options are …" version-specific, no accusation language, no internal
  detail.
- T&S queue and on-call for `revoked` and severe-report suspensions.

**Disclosure exceptions:** notification to the publisher may be **delayed**
only where immediate notice would compromise an active security/legal
investigation or is legally barred; delay is time-boxed, approved by T&S
lead (counsel where law requires), and recorded. Public surfaces show only
"We've taken this version down while we look into something" style neutral
copy during investigation — never accusations. Full policy in 06 §8.

**Refunds/billing:** `revoked` and safety `removed` versions trigger a
ledger review: charges for runs of the revoked version that failed or
produced no value are released/refunded by compensating ledger entries
(adjustments, never edits — M8 rules), subscription credits unaffected
balances are preserved, and the publisher's payout for the affected period
is held pending T&S disposition. Amounts stay integer minor units;
idempotency keys per refund batch. No refund mechanics exist in test-mode
billing beyond ledger correctness — live payment refunds await the payment
provider decision (open question, §18).

---

## 14. Appeals and strikes (pipeline hooks)

Policy detail lives in 06 (§7 appeals, §8 strikes/takedown). Pipeline hooks:

- `rejected` (T05/T08/T11/T18) opens a **14-day** appeal window; one appeal
  per version decision. Appeal → different reviewer (never the original,
  never same-org) → T21 on overturn.
- `revoked`/publisher-suspension actions carry the appeal path in their
  notification (06 §8), and an overturned revoke returns the version to its
  recorded `revoked_from` state via T34 — the **only** exit from `revoked`,
  encoded explicitly in the module, with both original and overturn records
  retained. (Together with T21, these are the module's two appeal
  exceptions; both are property-tested as such.)
- Strike accrual is evaluated on decision/revoke/report outcomes in the
  audit stream, not by reviewer discretion at decision time. Strikes affect
  future tier inputs (06 §3) and submission rights (06 §8), enforced at T01.

---

## 15. Failure behaviour per stage, reason codes, and timing targets

### 15.1 Failure classes

| Class | Meaning | Publisher sees | State outcome |
|---|---|---|---|
| Fixable-blocking | Publisher content/rules cause, publisher can fix | `changes_requested` with findings | T04/T07/T10/T17; editable; resubmit T19 |
| Hard-reject | Forgery, attacks, confirmed malice, catastrophic baseline fail | `rejected` with (possibly redacted) findings + appeal path | T05/T08/T11/T18; terminal* |
| Advisory | Should fix; does not block alone | Finding attached to approval/thread | No state change; may raise tier/escalate (§9.5) |
| Retryable-infra | Platform dependency down/timeout/capacity | "We're having trouble checking this right now; we'll retry automatically. You don't need to do anything." + attempt count | Stays in stage (T12); backoff retries; ops alerted; publisher may withdraw (T13) |
| Non-retryable-infra | Dependency permanently unavailable for this submission class (e.g. vuln DB unreachable beyond budget) | Same as retryable, plus T&S task ref | Stays in stage; T&S resolves manually; **never** auto-passed, never blamed on publisher |

Retry budget: exponential backoff with jitter, max 5 attempts per stage per
attempt-cycle, then the stage parks in T12-class with a T&S task. A parked
stage is an ops incident, not a publisher state.

### 15.2 Publisher-visible reason-code scheme

Stable prefixes, versioned with the rule set that emitted them:

| Prefix | Stage | Examples |
|---|---|---|
| `VAL_*` | validating | `VAL_SCHEMA`, `VAL_SEMVER`, `VAL_ARCHIVE_TRAVERSAL`, `VAL_FORBIDDEN_FILE`, `VAL_SIGNATURE_INVALID`, `VAL_KEY_REVOKED`, `VAL_PERM_UNDECLARED_SCOPE` *(also SCAN)* |
| `SCAN_*` | scanning | `SCAN_DEP_CRITICAL`, `SCAN_SECRET_LIVE`, `SCAN_LICENSE_INVALID`, `SCAN_MALWARE_CORROBORATED`, `SCAN_PERM_UNDECLARED`, `SCAN_EGRESS_PRIVATE`, `SCAN_TOOL_UNREACHABLE` |
| `EVAL_*` | evaluating | `EVAL_INJECTION_BASELINE`, `EVAL_PERM_HONESTY`, `EVAL_SUITE_BELOW_THRESHOLD`, `EVAL_SUITE_BROKEN`, `EVAL_SUITE_TIMEOUT`, `EVAL_REGRESSION` |
| `REV_*` | review | `REV_GUIDELINE` (finding carries `G-x.y` from 06), `REV_TIER_ESCALATED`, `REV_APPROVAL_EXPIRED` |
| `SYS_*` | system | `SYS_STAGE_TIMEOUT`, `SYS_GUARDRAIL_PAUSED`, `SYS_ROLLOUT_ROLLED_BACK`, `SYS_RELEASE_HELD_RECHECK` |

Every code ships with a plain-language message and a "what to do next"
line. Codes are part of the contract: renaming a code is a breaking change
requiring a contracts update + tests, exactly like an API field.

### 15.3 Timing targets (initial; measured and recalibrated in operation)

| Operation | Target |
|---|---|
| `validating` for a 50 MiB package | **<10s** end-to-end (schema, safety, signature) |
| `scanning` (static + deps + secrets + licences) | <120s typical; <600s worst case at size caps; beyond → `SCAN_*` timeout finding, never a silent pass |
| `evaluating` mandatory baselines | <15 min |
| `evaluating` publisher suites | Publisher-declared budget, hard cap 30 min wall (configurable by T&S, recorded per suite) |
| Stage pickup latency (submitted → validating claim) | <60s p95 |
| Scheduling precision (`date` mode) | ±60s |
| Rollout step advancement after dwell + green guardrails | ≤5 min |
| Search index: live visibility | ≤60s |
| Search index: takedown (suspend/revoke/remove) | ≤10s |
| Revoke/suspend kill propagation to run denial | ≤30s |
| Notification outbox delivery (in-app) | ≤60s |
| Tier 2 / Tier 3 first decision | 48h / 5 business days (SLA targets, §9.3) |

Targets are budgets to instrument, not vibes: every stage records
started/finished timestamps per attempt so breaches are computed from data.

---

## 16. Idempotency, atomicity, and the outbox

- **Single transition transaction.** A transition executes as: lock the
  version row → assert module transition + guards → update state (+ `attempt`
  / `transition_seq` fencing fields) → insert hash-chained audit event →
  insert outbox events (`event_id = transition_id`) → commit. If any step
  fails, nothing is visible. There is no "state changed but notification
  lost" window.
- **Outbox consumers** (search indexing §11.2, notifications, stats
  seeding, billing review tasks) are idempotent on `event_id`; at-least-
  once delivery with dedupe (portal outbox target, §16; today notifications are direct-insert, §1). Consumers re-check
  current state before acting (a delayed "went live" event must not
  resurrect a since-revoked version — `transition_seq` fencing).
- **Stage-job fencing.** Workers claim `(version_id, attempt, stage,
  archive_sha256, manifest_canonical_hash, state_seq)`; before committing a stage verdict they
  re-verify all still match. A withdrawal or hash change mid-stage
  fences the worker's result off — discarded, audit-logged as fenced, never
  applied to the new context.
- **Idempotency keys.** Submission: client-supplied key scoped to
  `(publisher, agent, semver)` — retry returns the original submission.
  Stage jobs: `(version, attempt, stage, hash)`. Rollout advance:
  `(rollout_id, step)`. Rollback/pause/resume/release: key per publisher
  action. Billing side-effects: existing ledger keys (M8).
- **Race semantics (withdraw vs stage-complete, release vs revoke):** the
  first committer wins; the loser receives the new current state with a
  plain-language explanation. No partial outcomes.
- **No direct state writes.** DB-level backstop: state column constrained to
  the enum; a trigger rejects content-column updates outside editable states
  (extending the existing published-immutability trigger). The trigger
  cannot encode the full table — the module (§17) remains authoritative and
  tests prove no other writer exists.

---

## 17. Module contract (the one state machine)

Implementation MUST consolidate all of the above into **one explicit, tested
state-machine module** — extending the existing `lifecycle.ts` is the
expected path, since M2 already established the pattern; a new package is
acceptable only if `lifecycle.ts` is deleted in the same change (no two
tables, even temporarily):

```text
// contract sketch — names illustrative, shape normative
VERSION_STATES                       // the 18 states, §3
TRANSITIONS: Record<From, Row[]>     // §4 verbatim: { to, trigger, actors, terminal?, guard_name }
canTransition(from, to): boolean     // pure
assertTransition(from, to): void     // throws LifecycleError(code=invalid_transition)
assertEditable(state): void          // draft | changes_requested only
transition(versionId, to, { actor, reasonCode?, idempotencyKey })
  // the ONLY writer: lock → assert → guards → update → audit → outbox (§16)
```

Requirements:

1. Pure where possible: `TRANSITIONS`/`canTransition`/`assertTransition` do
   no I/O (matching the existing module and the kernel/runstate purity
   pattern). I/O lives in `transition()`'s caller-visible service function.
2. Property tests enumerate the complete `from × to` grid against the table
   (existing `pure.test.ts` pattern, extended), including every forbidden
   example in §4's closing list, the two appeal exceptions T21/T34 (§14), and
   the sole `superseded` exit T35 (rollback reactivation, atomic with T28) —
   including a negative test that `superseded → live` outside a T28 rollback fails.
3. Guards that need data (tier quorum, checklist completeness, hash
   currency, approval validity) are named functions called by
   `transition()`, each unit-tested with negative cases.
4. CLI, API routes, workers, and scheduler all call `transition()`; an
   architecture test fails CI if any other module writes `agent_versions.state`.
5. The §4 table and this module are reviewed together: a change to one
   without the other fails review (06 §9 maintenance rule).

---

## 18. Verification expectations for implementation

(Recorded here so the doc does not become unfalsifiable.)

- Mutation/property tests on the transition table; negative tests per guard.
- Pipeline integration tests per stage verdict class (fixable, hard-reject,
  retryable-infra) using the existing malicious corpus + eval fixtures.
- Race tests: withdraw-during-scan, revoke-during-rollout-step,
  release-vs-recheck-failure.
- Rollout bucketing property tests: determinism, monotonicity, per-version
  independence.
- Timing-target instrumentation tests in CI (validate <10s at 50 MiB on
  reference hardware) and operational dashboards for the §15.3 table.
- Security review of the implementing change before commit (auth/permissions/
  lifecycle are human-gate territory), per project rules.

## 19. Open questions owned outside this document

Recorded, not decided here (see 06 for policy-side twins):

1. Exact `run.source` values/backfill for existing runs, and whether
   `production` is the literal enum value (§12 implementation note).
2. The metadata-only field allowlist split (§11.3) — needs contracts-package
   work to define which manifest fields, if any, move outside the signed
   manifest; until then §11.3's "never eligible" default governs everything.
3. Guardrail thresholds (§10.4) are calibration starting points; who owns
   recalibration cadence and the predecessor-baseline windows needs an
   operational owner named before launch.
4. Live refund mechanics await the real payment-provider decision (§13);
   test-mode ledger behaviour is specified, money movement is not.
5. Whether Tier 3's "Security Reviewed" badge should also be time-bounded
   (re-attestation on rule-set major version changes) — §9.1 binds it to a
   checklist version, but expiry policy is a 06 decision.
