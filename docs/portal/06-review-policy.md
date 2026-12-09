# 06 — Review policy (Store Guidelines)

> **⚠ DRAFT — NEEDS PROFESSIONAL / LEGAL REVIEW BEFORE ANY USE.**
> These guidelines are a working draft written for product planning. They are
> **not legal advice**, have not been reviewed by a lawyer or other qualified
> professional, and must not be relied on as such. Nothing in this document is
> a claim that AgentStore, any listing, or any publisher complies — or does
> not comply — with any law, regulation, platform policy (including other
> stores' rules), accessibility standard, or contractual obligation. Terms
> like "illegal", "defamatory", or "infringing" below describe review
> *concerns to escalate*, not legal conclusions; reviewers do not make legal
> determinations. **Never claim compliance** in storefront copy, badges, or
> publisher communications based on this draft.

**Status: PLANNING — DRAFT.** Companion mechanics document:
[05-release-pipeline.md](./05-release-pipeline.md) (state machine, stages,
rollout, appeals plumbing). This document owns *policy*: what listings must
be, how risk tiers are assigned, who may review, strikes, takedowns, and
preview boundaries. Where the two disagree, **pipeline safety mechanics in
05 win** and this document must be corrected.

**Scope note.** AgentStore does not execute arbitrary uploaded code outside
its sandbox, publishers host declarations rather than remote agents
(`kind = remote` reserved, ADR-0006), and there are no publisher
organisations yet ("publisher" = the authorised publisher account; apply to
authorised members when organisations exist). Guidelines apply to agent,
tool, and team listings and to their versions, metadata, and updates.

---

## 1. How to read these guidelines

Every guideline has a stable ID `G-<group>.<n>` (groups are fixed; IDs are
never reused — a retired guideline is marked retired, not recycled).

Each guideline states: **Rule** (what must hold), **Why** (rationale in one
line), **Evidence reviewers look for** (what to actually inspect), and
**Typical severity**:

| Severity | Meaning |
|---|---|
| **Reject** | The listing/version must not be listed as-is. The publisher's path is a new, corrected version (or an appeal, §7). Used where harm, deception, or rights violations are the issue, not mere bugginess. |
| **Changes requested** | Fixable before listing/relisting. Precise, evidence-backed fixes are named; resubmission is expected. The default for honest mistakes and quality gaps. |
| **Advisory** | May be approved with the note recorded. Counts toward tier inputs and publisher history (05 §9.5). Repeated advisories on the same point escalate to changes-requested. |

Severity is *typical*, not automatic: a guideline's severity describes the
usual case; reviewers record aggravating/mitigating facts in findings
(05 §9.4) and T&S adjudicates disputes. A finding always cites the guideline
ID(s), evidence, and a suggested fix.

**Escalation principle:** when unsure whether something is deception, harm,
or an honest mistake, treat evidence of *intent or concealment* as the
severity driver, not the size of the mistake.

---

## 2. Store Guidelines

> Canonical home moved 2026-12-09: the full guideline texts
> (G-1.1…G-8.6, 52 guidelines) live in `docs/policy/store-guidelines.md`
> (versioned DRAFT v0.1.0-draft; the single source rendered identically by
> the portal, the Review Console and the public docs per brief §12.7).
> This section previously duplicated them; the duplication was removed
> during hostile-review reconciliation (ADR-0008). Amend guidelines ONLY
> in `docs/policy/store-guidelines.md` (plus a `docs/policy/CHANGELOG.md`
> bump). Sections 3–10 of this document (tiers, sampling, SLA, appeals,
> strikes) stay here as the interpreting policy.

| Family | Guidelines | Focus |
|---|---|---|
| G-1 Safety and harm | G-1.1–G-1.7 | User safety, abuse resistance |
| G-2 Honesty and deception | G-2.1–G-2.7 | Claims match behavior; no manipulation |
| G-3 Permissions and privacy | G-3.1–G-3.7 | Declared vs actual access; data handling |
| G-4 Functionality and quality | G-4.1–G-4.7 | Real, working, complete listings |
| G-5 Monetisation and pricing | G-5.1–G-5.6 | Honest pricing; no dark patterns |
| G-6 Impersonation and intellectual property | G-6.1–G-6.5 | Identity, trademarks, copyright |
| G-7 Code agents (additional) | G-7.1–G-7.7 | Sandbox fitness, egress, dependencies |
| G-8 Tool and team listings (additional) | G-8.1–G-8.6 | Endpoint security, scope honesty, composition |

## 3. Risk tiers

Tier is computed at `in_review` entry (05 §9.1) and stored on the attempt.
**Tier = the maximum bump any input produces** — inputs never average down.
Good history never waives a high-scope bump.

| Tier | Meaning | Review required | Badging |
|---|---|---|---|
| **Tier 1** | Low-risk, gates clean, established clean publisher | Auto-approval by system after all stages pass, **plus sampling** (§4) | None from review (no "Security Reviewed") |
| **Tier 2** | Standard risk | **One** human reviewer decision | None |
| **Tier 3** | High risk | **Two** reviewers (independent provisional decisions) **+ security checklist** (05 §9.2) | **"Security Reviewed" badge only here**, bound to (version, hash, checklist version) |

### 3.1 Tier inputs

| Input | Tier 1-compatible | Tier 2 | Tier 3 (any one forces Tier 3) |
|---|---|---|---|
| Permission scopes vs predecessor | No new scopes; no risk increase | New low/medium scope; pattern widening | New **high-risk / always-approve** scope (kernel taxonomy); scope widening on sensitive data |
| Kind | Declarative, no code | Declarative using first-party platform tools only | **Any `code` kind version** |
| Tools / egress | None new; egress unchanged | New first-party tool; new declared egress domain | New tool-server; egress to sensitive categories; undeclared-egress advisory |
| Pricing change | None | Model/amount change within declared caps | New money-affecting model or cap removal; cost-per-run jump >2× predecessor estimate |
| Publisher history | ≥10 clean releases, no open findings, no strikes in 12mo | New-ish publisher (<10 releases) or minor history | Any strike (§8) in 24mo; prior revoke of any version; prior sampled-release failure |
| Update delta | Patch-level: no permission/pricing/tool/egress/instruction-surface change | Minor functional change; new example tasks | Permission-widening, instruction-surface rewrite, new data categories, new languages making new claims (G-4.7) |
| Data sensitivity | No personal data beyond declared function; retention `none/short` | New personal-data type; longer retention | Sensitive categories (G-3.6); training-use change; new third-party sharing |
| Listing type | Plain declarative agent | Tool listing (G-8) plain; team of already-Tier-2 members | Team containing a code agent or Tier 3 member; tool server receiving sensitive data |
| Automated signals | All clean, no advisory-major | Advisory findings present | Scanner heuristic hit (05 §8.2.5), borderline injection-baseline margin, permission-honesty advisory |
| Audience | General | `mature` content rating | Minors reachable + data collection (G-1.6/G-3.6 combined) |
| Trusted-publisher status / priority | No tier effect | No tier effect | No tier effect — affects SLA/sampling **priority only**, never lowers the tier |

Trusted-publisher priority is **not a tier input**: it may affect queue/SLA
ordering and sampling priority only, and never lowers the computed tier
(inputs never average down, §3 intro — this resolves the apparent tension
between rewarding trusted publishers and the never-average-down rule).

**Worked examples:**

- Declarative meeting-notes agent v1.2.1, changelog-only change, no scope/
  pricing/tool delta, established publisher, clean scans → **Tier 1**
  (sample-eligible).
- Same agent adding a calendar write scope (medium risk, always-approve off)
  → **Tier 2** minimum; if the workspace update widens permissions, the
  widening still needs workspace approval at install/update time (05 §11.1)
  regardless of tier.
- Code agent adding a payments tool-server dependency → **Tier 3** on two
  independent inputs (code kind; new money-touching tool-server).
- A clean-history publisher's third release ever → **Tier 2** (history input:
  first-releases rule, §4), even if the artifact is trivial.

### 3.2 Tier changes mid-review

Raises are automatic and recorded (05 §9.1). Lowering is allowed **only to
the computed input floor, only by the T&S lead**, with a recorded rationale —
never below that floor, and inputs are never averaged down (the tier is the
maximum bump any input produces, §3 intro). A Tier 3 input present means
Tier 3, full stop; no lowering can shed it.

---

## 4. Tier 1 auto-approval and sampling policy

- **Eligibility:** Tier 1 computation (§3.1), all pipeline stages passed with
  no blocking findings, no deterministic escalation signal (05 §9.5).
- **First-releases rule:** a publisher's **first 3 releases are always human-
  reviewed at Tier 2 minimum (the Tier 2 floor — one human reviewer), NOT
  Tier 3**, regardless of tier computation (a Tier 3 input in §3.1 still
  forces Tier 3 on its own merits). Auto-approval is earned, bounded, and
  revocable — never a default for strangers.
- **Sampling rate (initial policy default): 1 in 10 (10%)** of auto-approved
  releases get a full human post-review, drawn by server-side selection at
  approval time (05 §9.5), target completion within **5 business days**.
  Selection is additionally *stratified*: borderline-signal releases are
  sampled at higher rates or escalated pre-release (05 §9.5) — sampling is
  random within strata, never publisher-predictable.
- **Pause rule:** if sampled reviews find a blocking issue in **>5% of
  sampled releases over a rolling 90 days**, or **any single critical miss**
  (G-1/G-2.2/G-3.4 class), Tier 1 auto-approval **pauses platform-wide**
  (all Tier 1 candidates queue for human Tier 2 review) until T&S recalibrates
  (guidelines, gates, or tier inputs) and lifts the pause by recorded
  decision. Per-publisher: one sampled miss raises that publisher to human
  review for the next 10 releases; two misses remove Tier 1 eligibility for
  12 months (§8 interplay).
- **Rate ownership:** the 10% / 5% figures are policy defaults in this draft.
  T&S may tune them (audited config change, 05 §17) with rationale recorded;
  they are reviewed at every calibration cycle (§5) against miss rates.
  Sampling exists to *measure* the auto-approve error rate — a sample that
  is never analysed is theatre.
- Auto-approved releases carry **no review badge**. Store copy must not imply
  human review where none occurred (G-2.1 applies to us too).

---

## 5. Reviewer independence, calibration, and re-review

### 5.1 Independence

- **No own-org:** a reviewer must not review any submission from a publisher
  they are a member of, employed by, contracted by, or financially interested
  in (including token/revenue interests, however small). Enforced by the
  assignment exclusion and re-checked at decision time (05 §9.2).
- **No self-review:** submitter ≠ reviewer, structurally, including via
  alternate accounts (identity-level check).
- **Conflict declarations:** reviewers maintain standing declarations
  (employers, investments, prior roles, close collaborators) and per-case
  recusals. Declaring a conflict is a non-punished, expected action;
  *failing* to declare a discovered conflict is a conduct issue. Declarations
  are reviewed quarterly and after any incident.
- **Tier 3 two-reviewer rule:** independent provisional decisions before
  conferral (05 §9.2). Both reviewers' identities are recorded on the
  decision; the security checklist needs at least one security-capable
  signatory per item.
- **Separation from appeals:** an appeal reviewer must be different from the
  original reviewer(s) and free of conflicts with both parties (§7).
- Reviewers are recruited/trained against these guidelines; no guideline
  decision is made by someone who has not passed calibration (§5.2).

### 5.2 Calibration

- **Monthly blind re-review:** a sample (default 5%) of decided submissions
  is re-decided by a second reviewer who does not see the original outcome.
  Agreement rates and severity deltas are measured per guideline ID.
- **Ambiguity log:** disagreements and unclear guidelines are logged as
  guideline defects, not reviewer errors, and worked into the next guideline
  revision (§9). A guideline that calibrated reviewers cannot apply
  consistently is a policy bug.
- **Calibration sessions:** reviewers periodically decide shared anchor cases
  (approved, changes-requested, rejected exemplars) and discuss deltas.
- No individual is ranked/punished on raw overturn rate alone; patterns are
  coaching signals and, if persistent, a privilege (review scope) question
  for the review lead.

### 5.3 Ongoing re-review of live listings

- **Periodic:** live agent listings are re-sampled for content review on a
  risk-weighted cycle (Tier 3-origin listings and code agents more often).
- **Event-driven:** problem reports (§8.3/05 §10.4), guardrail trips, eval
  drift on re-runs, new scanner signatures matching live hashes, rule-set
  major updates, and report-corroborated guideline concerns trigger
  re-review of the affected live version; outcomes follow 05 §13
  (suspend/revoke where warranted).
- Re-review findings against a *live* version default to
  suspend-then-decide for G-1/G-3.4-class issues, and changes-requested-
  for-next-version for quality issues — live users are not held hostage to
  listing hygiene, and users are not exposed to live harm while paperwork
  completes.

---

## 6. SLA policy

Pipeline mechanics (clocks, estimates, breach behaviour) are in 05 §9.3.
Policy commitments:

| Tier | First-decision target | Notes |
|---|---|---|
| Tier 1 (system) | Stage timing targets (05 §15.3) | Sampled post-reviews: complete within 5 business days |
| Tier 2 | **48 hours** from `in_review` entry to first decision | Configurable by T&S (audited); measured weekly |
| Tier 3 | **5 business days** from `in_review` entry to completed dual review + checklist | Configurable by T&S (audited); measured weekly |

- SLA targets are **staffing commitments, never release mechanisms**: breaching
  an SLA escalates internally and updates the publisher's estimate; it never
  auto-approves (05 §9.3).
- Publisher-wait time (`changes_requested` dwell) never counts against
  AgentStore's SLA; blocked-infra time (05 T12) is reported separately and
  excluded from both SLA and estimate computation, but visible in ops metrics.
- Persistent breach (>10% of tier decisions in a rolling month) triggers a
  resourcing/policy review: raise staffing, tighten tier inputs, or amend
  the target by recorded decision — silently missing targets is not an
  option this policy permits itself.

---

## 7. Appeals policy

- **One appeal per decision per version**, filed within **14 days** of the
  decision notification, by the publisher. Grounds: guideline misapplied,
  material evidence error, or genuinely new evidence. "We disagree with the
  severity" without new facts is not a ground; it may still be submitted as
  context but does not extend the process.
- **Decided by a different reviewer** (§5.1) at one tier above the original
  decision's tier where the pool allows (a Tier 2 rejection is appealed to a
  Tier 3-capable reviewer). SLA target: **5 business days** to appeal decision.
- **Outcomes:** uphold; or overturn to `in_review` for fresh review (05 T21)
  — the sole overturn outcome. There is no overturn-to-`changes_requested`
  outcome; any narrowed findings are raised afresh in the new `in_review`
  review. Appeal outcomes are recorded with reasoning and feed calibration
  (§5.2).
- **Finality:** the appeal decision is final for that version/content. The
  publisher's remaining path is a new version. Serial appeals on the same
  facts are rejected without re-review. Finality does not apply to *new*
  evidence of platform error discovered later — that route is T&S lead
  review, recorded as such, not a second appeal.
- Safety-interim actions (suspend/revoke under §8) stay in effect during
  appeal unless the appeal reviewer orders otherwise with T&S concurrence;
  appealing a revoke does not restart runs.
- Appeal statistics (filed/upheld/overturned by guideline) are reviewed in
  calibration; a guideline with a sustained high overturn rate is presumed
  defective (§9).

---

## 8. Strikes, restrictions, takedown, and revoke

### 8.1 Strikes schedule

Strikes accrue from recorded outcomes (rejects for guideline violations,
sampled-review misses, corroborated reports) — not from reviewer mood.
Points decay; severity and pattern both matter.

| Level | Trigger examples | Effect | Expiry |
|---|---|---|---|
| **Advisory record** | Advisory findings (05 §9.4) on otherwise-approved releases | Recorded; feeds tier inputs | 6 months, then cleared if no repeat |
| **Strike 1 (minor)** | Fixable deception-adjacent issues: overstated claims (G-2.1), sloppy data declarations (G-3.3) fixed promptly on request | Formal warning with specifics; publisher moved to human review (no Tier 1) for next 5 releases | 12 months |
| **Strike 2 (major)** | Repeat minor within 12mo; hidden functionality (G-2.3); bait pricing (G-2.4/G-5.4); undisclosed sharing (G-3.7) | Submission rights restricted: all releases Tier 3 for 6 months; live listings re-reviewed; new submissions may be paused up to 90 days | 12 months from incident; restriction lifts only by T&S decision after clean period |
| **Strike 3 / critical** | Malware/exfiltration (G-1.2), credential harvesting (G-3.4), impersonation/fraud (G-6.1, G-2.2), ban evasion (new account to escape strikes) | Publisher suspension (pending investigation, then termination decision); affected versions revoked (05 T31); new accounts from same operator treated as continuation | Critical strikes do not expire by time alone; reinstatement requires T&S lead decision with evidence the cause is cured |

- Prompt, honest self-correction (publisher reports own defect, fixes via new
  version) is mitigating and recorded as such; concealment after discovery is
  aggravating and can raise the level.
- Strike notices state the guideline IDs, evidence, level, effects, expiry,
  and appeal path. Interim safety actions (§8.2) may precede the strike
  decision; the strike record follows the investigation.

### 8.2 Takedown / revoke criteria

**Immediate revoke** (05 T31; kill target ≤30s, delist ≤10s) where any holds:

- Confirmed malware, credential theft, or exfiltration behaviour (G-1.2/G-3.4);
- Content whose listing would facilitate serious wrongdoing or endanger
  people (G-1.1/G-1.3), on T&S determination;
- Court/regulatory order or a legally-reviewed rights removal requiring
  immediate effect;
- Fraud against users or the platform (fake billing, counterfeit identity)
  in progress.

**Suspend-then-decide** (05 T29) where credible, unconfirmed-but-serious
signals exist (corroborated heuristic + dynamic evidence, severe report
triage, sampled-review miss on a live safety guideline). Suspension is the
default while facts are gathered; it converts to revoke, removal, or
reinstatement on findings.

**Remove without revoke semantics** (05 T32) for publisher-requested removal
and non-fault legal/rights removals; pinned-workspace migration window per
05 §13.

### 8.3 Disclosure exceptions

- Publishers are notified of takedown/revoke/suspension with reason code,
  guideline IDs (where safe), evidence pointers, and appeal path — **except**
  notification may be delayed where immediate notice would compromise an
  active security/legal investigation or is legally prohibited. Delay is
  time-boxed (default ≤14 days), approved by T&S lead (counsel where law
  requires), recorded, and revisited on expiry; it is an exception with an
  audit trail, not a default.
- Public surfaces during investigation use neutral copy ("unavailable while
  we look into this"); no accusations, no naming of reporters, no disclosure
  of detection rules that would aid evasion.
- After resolution, a transparency summary (what was removed/suspended, which
  guideline class, counts) is published on the platform's normal cadence.
  Individual publishers are identified in transparency reporting only where
  T&S/legal review approves; aggregate counts are always publishable.
- Reporter identities are never disclosed to publishers. Report contents are
  handled per the reports system (protected fields stay protected, 03 §1.4).

---

## 9. Metadata-only changes, preview boundaries, and maintenance

### 9.1 Metadata-only changes

Policy (mechanics in 05 §11.3): presentation-only fields outside the signed
manifest may change without a new version, after eligibility + light checks,
with full audit and snapshot rollback. **Anything touching permissions,
tools, pricing, entrypoint, data-handling, instructions, schemas, or signed
manifest content is a new version through the full tiered pipeline** — there
is no "minor edit" bypass, and attempting to route version content through
the metadata path is itself a G-2.3/G-5.5 finding. The eligible-field list
must be enumerated in `packages/contracts` and tested (05 §19); until that
list exists, nothing is metadata-only-eligible.

### 9.2 Preview-channel policy boundaries

Policy (mechanics in 05 §12): invite-only (≤100 named testers), ≤90-day
expiry, must have passed validating/scanning/mandatory baselines, runs
labelled `run.source = preview` and excluded from all public stats,
guardrails, and badges. Boundaries:

- Preview is a testing tool, not a shadow storefront: public distribution,
  advertising a preview as available, or charging for preview access beyond
  platform-metered run costs (G-5.2 applies) is a violation.
- "Preview — not reviewed or approved" labelling is mandatory and unremovable
  by the publisher (05 §12).
- Testers must be informed their runs are pre-release and may be revoked;
  publisher is responsible for tester data handling during preview (their
  own data practices declaration still applies, G-3.3).
- A preview channel confers **no** approval implication, tier credit beyond
  gate passage, or storefront presence. A version can preview and still be
  rejected.
- Channels are suspended immediately on severe tester reports or new
  safety signals (05 §12), independent of main-state.

### 9.3 Maintenance of this policy

- Guideline IDs are stable; text changes are versioned (`guideline_version`
  recorded on every finding/decision, 05 §8). Decisions cite the version
  they were decided under.
- Changes to guidelines, tier inputs, sampling rates, or SLA targets require
  T&S ownership + recorded rationale, and take effect for submissions entering
  `in_review` after the change (never retroactively against in-flight reviews
  except safety tightenings, which are recorded as such).
- Calibration overturn/ambiguity data (§5.2, §7) is an input to every revision.
- **Legal/professional review gate:** before these guidelines (or any badge,
  e.g. "Security Reviewed") are shown to users as commitments, they require
  review by qualified legal/professional advisors covering at minimum:
  consumer-protection and advertising-claims exposure (G-2, G-5), privacy
  representations (G-3), IP process (G-6), and the disclosure/takedown
  process (§8.3). Until that review happens, storefront copy must describe
  review factually ("reviewed against our published guidelines on <date>")
  without compliance claims of any kind.

---

## 10. Open questions for policy owners

Recorded, not decided here:

1. Sampling numbers (§4: 10% rate, 5% pause threshold, first-3 rule) are
   starting defaults — who owns tuning, and what miss-rate data would change
   them? Needs an operational owner before launch.
2. Appeal window (14 days) and strike periods (§8.1) need legal input on
   enforceability across jurisdictions where publishers reside.
3. "Security Reviewed" badge (§3): wording, expiry/re-attestation on rule-set
   major changes, and whether it should exist at all before legal review —
   §9.3 gate applies.
4. Sensitive-category handling (G-3.6: health/financial/biometric) may need
   outright prohibitions rather than Tier 3 gating depending on legal advice;
   this draft deliberately does not decide that.
5. Transparency reporting cadence and publisher-identification rules (§8.3)
   need a legal/communications decision before the first publish.
