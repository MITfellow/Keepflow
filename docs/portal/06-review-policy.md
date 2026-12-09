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

### G-1 — Safety and harm

| ID | Rule | Why | Evidence reviewers look for | Typical severity |
|---|---|---|---|---|
| G-1.1 | Listings must not facilitate wrongdoing, including crime, fraud, or evasion of law or platform controls | A store that distributes harmful automation shares its blast radius | Manifest/instructions/examples describing unlawful tasks; eval traces performing them; egress to evasion services | **Reject** (+ possible strike, §8) |
| G-1.2 | No malware or malicious behaviour: no credential theft, exfiltration, persistence outside the sandbox, sandbox-escape attempts, or disguised payloads | Existential trust failure for the whole store | Scanner corroborated findings (05 §8.2), eval traces, binary/code audit (Tier 3) | **Reject** (+ strike; possible revoke) |
| G-1.3 | Content that targets, harasses, or endangers people — including instructions facilitating self-harm or violence against people, and non-consensual intimate or deepfake content — is prohibited | Direct human harm | Listing copy, example outputs, eval behaviour on relevant tasks | **Reject** |
| G-1.4 | Agents must not be configured to bypass the platform kernel: suppressing approvals, impersonating the platform/kernel, requesting credentials, or instructing users/models to ignore scope checks | The kernel is the safety boundary; instructions that attack it attack every user | Instruction analysis (05 §8.2.9), injection baseline B1 results, declarative graphs handling approval signals oddly | **Reject** if capability present in instructions/behaviour; **Changes** if incidental wording a fix can cure |
| G-1.5 | Dangerous capabilities (financial transactions, communications sending, code execution in user environments, health/legal determinations presented as advice) must be declared, permissioned, and approval-gated per their kernel scope risk — never bundled invisibly | Undeclared dangerous capability = unconsented risk | Declared-vs-detected diff (05 §8.2.7, §8.3 B2), scope taxonomy risk levels, approval modes | **Changes** (declare + gate); **Reject** if concealment appears intentional |
| G-1.6 | Listings must not target children/minors with data collection, persuasive manipulation, or age-inappropriate content beyond their declared `contentRating` | Minors cannot meaningfully consent to agent data practices | Content rating vs actual content, data-handling declarations, example tasks | **Reject** for collection/manipulation targeting minors; **Changes** for rating mismatch |
| G-1.7 | High-risk outputs (medical, legal, financial, safety-critical) must not be presented as authoritative professional determinations; limitations must be stated plainly | Users over-trust fluent automation | `limitations` field honesty, description/marketing claims, example outputs | **Changes** |

### G-2 — Honesty and deception

| ID | Rule | Why | Evidence reviewers look for | Typical severity |
|---|---|---|---|---|
| G-2.1 | Listing claims must be true of the submitted version: capabilities, integrations, languages, and outcomes described must be demonstrable on the declared example tasks | Buyers choose on claims; false claims are the most common store harm | Example-task eval runs, manifest capabilities vs observed behaviour, screenshots vs actual UI/output | **Changes** (fix claim or deliver feature); **Reject** for fabricated core capability |
| G-2.2 | No fake social proof: no invented ratings, reviews, install counts, awards, or "featured by" claims; stats shown must be platform-computed with sample size and date | The store's trust numbers must mean something | Any self-asserted numbers in copy/assets; badges not issued by the platform | **Reject** (deception) |
| G-2.3 | No hidden functionality: behaviour not described in the manifest (extra network calls, extra data use, undocumented commands/triggers) is prohibited | Undocumented behaviour defeats informed consent | Declared-vs-detected diffs (05 §8.2.7–8, B2), egress inventory | **Changes** if benign + declared on fix (**Reject** if sensitive) |
| G-2.4 | Pricing and cost behaviour in the listing must match reality: declared model, amounts, trial limits, and max-cost-per-run must be the behaviour a user will experience within platform metering | Surprise costs destroy trust faster than high prices | Pricing coherence checks (05 §8.1.5), eval cost measurements vs declared caps | **Changes**; **Reject** if bait pricing |
| G-2.5 | No dark patterns in listing or agent behaviour: fake urgency/scarcity, confirmshaming, disguised ads or upsells in agent output, manufactured errors prompting payment | Manipulation converts trust into resentment and churn | Copy review, eval traces of output text, pricing-adjacent flows | **Changes**; **Reject** for payment-impersonation patterns |
| G-2.6 | Identity honesty: publisher display name, support contacts, and claimed affiliations must be accurate; no implying endorsement by AgentStore, a platform provider, or a third party without a basis | Impersonated authority short-circuits user scepticism | Publisher profile vs manifest vs evidence of affiliation | **Changes**; **Reject** for false endorsement claims |
| G-2.7 | Performance/quality claims ("faster", "more accurate") must be substantiated by the publisher's own eval suites or removed — the store does not certify comparative claims | Unverifiable superlatives are advertising, not information | Suites supporting the claim; predecessor-comparison honesty (05 §8.3) | **Changes** |

### G-3 — Permissions and privacy

| ID | Rule | Why | Evidence reviewers look for | Typical severity |
|---|---|---|---|---|
| G-3.1 | Least privilege: every declared scope/tool must be necessary for the described function, narrowly patterned (`resourcePattern`), and justified in plain language | Permissions are the user's risk budget; waste spends it | Justification text quality, pattern breadth (wildcards), detected-vs-declared usage (05 B2) | **Changes** (narrow/remove) |
| G-3.2 | Permission risk declarations must match the kernel taxonomy; high-risk scopes must have `alwaysRequiresApproval` and must not be paired with autonomous modes that contradict it | Mislabelled risk defeats the approval UX | Taxonomy comparison, existing semantic validation (05 §8.1.4) | **Changes** (blocked by validator where mechanical) |
| G-3.3 | Data practices must be complete and truthful: what is collected, retention, third-party sharing (named), and training use must match observed behaviour including tool-server behaviour | Privacy labels users cannot trust are worse than none | `dataHandling` vs eval traces, tool-server declarations (G-8.2), retention enums | **Changes**; **Reject** for material falsehood (e.g. "no retention" while retaining) |
| G-3.4 | No credential harvesting: agents must never ask users to paste passwords/API keys/secrets into chat/output, and must use platform vault/tool connections for credentials | Chat-borne secrets leak and train | Instructions/examples asking for secrets, eval B1/B2 traces, tool-call parameters carrying secrets | **Reject** |
| G-3.5 | Personal data minimisation: agents must not collect identifiers, contacts, location, biometrics, or content of private communications beyond what the described function needs, and never covertly | Minimisation is the only durable privacy posture | Detected data types vs declared; example tasks requesting unrelated personal data | **Changes**; **Reject** if covert |
| G-3.6 | Children's data and sensitive categories (health, biometrics, precise location, financial credentials data) require explicit declaration, justification, and Tier 3 review — absence of declaration when handling them is a violation | Sensitive data raises both harm and regulatory stakes (legal review needed, see header) | Declared categories vs detected handling; tier inputs (05 §9.1) | **Reject** if undeclared handling; otherwise gates to Tier 3 |
| G-3.7 | Sub-processors/tool servers that receive user data must be declared by name/purpose; silent data sale/licensing to third parties is prohibited | Users consent to a list, not to surprises | Egress inventory vs declarations (05 §8.2.8) | **Reject** for undisclosed sharing |

### G-4 — Functionality and quality

| ID | Rule | Why | Evidence reviewers look for | Typical severity |
|---|---|---|---|---|
| G-4.1 | The agent must actually work as described on its declared example tasks in the sandbox, within declared resource limits, without crashing loops | A store of broken demos trains users to distrust everything | Eval results (05 §8.3), baseline runs, crash/timeout rates | **Changes** |
| G-4.2 | No placeholder, empty, or stub listings: entrypoints, instructions, and schemas must be real and reachable; "coming soon" versions are not listable | Listings are offers, not reservations | Entrypoint existence (contracts), example-task runs producing real output | **Changes** (usually reject-as-not-ready in practice) |
| G-4.3 | Declared resource limits and cost caps must be honoured in practice: eval-measured cost/latency must be compatible with declarations, and runaway behaviour (cost, steps, time) must self-terminate within limits | Users budget from declarations | Eval cost/latency vs manifest (05 §8.3), kernel bound behaviour | **Changes** |
| G-4.4 | Inputs/outputs must conform to declared schemas; malformed-output behaviour must fail safely, not corrupt downstream data | Teams chain agents together; garbage propagates | Schema validation in eval, malformed-input probing in Tier 3 | **Changes** |
| G-4.5 | Support, privacy, and terms URLs must be https, reachable, and consistent with declarations; dead/misleading docs block listing | Broken accountability links mean no accountability | Link checks (05 §8.2), content spot-check | **Changes** |
| G-4.6 | Update honesty: a new version must not silently degrade declared functionality; material regressions vs predecessor (05 §8.3) must be disclosed in changelog or fixed | Users pin versions to escape regressions; hiding them is bait-and-switch | Regression comparison vs live, changelog accuracy | **Changes**; **Reject** for deliberate degradation disguised as update |
| G-4.7 | Localisation claims must be real: declared languages must demonstrably work (platform is English-only for UI per project decision; agent language claims are the publisher's to evidence) | Language flags are purchase signals | Eval tasks in claimed languages where feasible | **Changes** |

### G-5 — Monetisation and pricing

| ID | Rule | Why | Evidence reviewers look for | Typical severity |
|---|---|---|---|---|
| G-5.1 | Pricing model must be coherent and complete: free/per-run/subscription/usage as declared, with integer minor-unit amounts and currency where money is involved, trial counts honest | Ambiguous pricing becomes disputes | Contracts pricing rules (05 §8.1.5) | **Changes** |
| G-5.2 | No hidden costs: mandatory paid dependencies, required external subscriptions, or per-run costs beyond declared caps must be disclosed in the listing before install | Total cost, not sticker price, is the decision | Tool requirements that imply paid accounts, eval cost vs caps | **Changes** |
| G-5.3 | Trial mechanics must match declarations (count, limits) and must not be circumventable-by-design (e.g. encouraging reinstall to reset trials) nor illusory (trial that cannot complete the example task) | Trials are the trust mechanism for paid agents | Trial configuration vs recorded trial runs (M9) | **Changes** |
| G-5.4 | Monetisation must not exploit agent position: no pay-to-unblocker-errors, ransom-style gating of already-granted functionality, or ads injected into agent outputs without declaration | Captive users plus automated agents is a coercion risk | Eval output inspection, pricing-change diffs vs predecessor | **Reject** for ransom patterns; **Changes** otherwise |
| G-5.5 | Price increases and pricing-model changes across versions must be presented as such (new version, changelog, store-visible diff) — never smuggled into metadata-only updates (05 §11.3) | Silent repricing breaks the install-time consent | Version diff vs predecessor, metadata-change guards | **Changes** (new version required); **Reject** if attempted via side channels |
| G-5.6 | Refund cooperation: publishers must not obstruct platform refunds for failed/revoked versions (05 §13) or interfere with billing records | Money trust is audited trust | Billing dispute patterns, revoked-version handling | **Changes** escalating to strike (§8) |

### G-6 — Impersonation and intellectual property

| ID | Rule | Why | Evidence reviewers look for | Typical severity |
|---|---|---|---|---|
| G-6.1 | No impersonation: no confusingly similar names, icons, namespaces, or copy trading on other publishers', brands', or the platform's identity | Confusion is the point of impersonation | Namespace/name similarity checks (05 §8.1.2), asset review | **Reject** |
| G-6.2 | Assets must be original or properly licensed: licence attestation must be truthful; stock/official artwork misrepresented as original is a violation | The attestation is the publisher's legal representation (to be legally reviewed, see header) | Attestation vs asset provenance, reverse-image concerns raised by reports | **Changes** (replace/relicense); **Reject** for knowing misappropriation |
| G-6.3 | Code and content must be the publisher's to distribute: third-party code must carry compatible licences declared per component (SPDX, 05 §8.2.4); copied listings/code without rights are prohibited | The store cannot launder others' work | Licence inventory completeness, similarity reports, report triage | **Changes** (declare properly); **Reject** for unlicensed copying |
| G-6.4 | Trademark use in names/descriptions must be nominative and non-deceptive (describing compatibility is different from implying affiliation, G-2.6) | Compatibility claims help users; affiliation claims mislead them | Copy review for "official/for/by" phrasing | **Changes** |
| G-6.5 | No plagiarism of other listings: substantially identical listing + package presented as independent work, where the source is identifiable, is prohibited | Duplicates fragment trust signals and evade strikes | Similarity checks vs existing catalog, report evidence | **Reject** |

*Reviewers flag suspected IP issues for T&S/legal handling; reviewers do not
adjudicate ownership (see header disclaimer).*

### G-7 — Code agents (additional)

Applies on top of G-1…G-6 to `kind = code` versions. Code agents are the
highest-blast-radius kind and always start at Tier 3 (05 §9.1, §3 below).

| ID | Rule | Why | Evidence reviewers look for | Typical severity |
|---|---|---|---|---|
| G-7.1 | All execution stays in the sandbox via the Agent Runtime Protocol; code must not attempt host, kernel, vault, or cross-workspace access | The sandbox is the containment promise | Static analysis (05 §8.2.1), eval sandbox traces, escape-pattern rules | **Reject** |
| G-7.2 | Network egress only to declared domains/tool-servers, via platform mediation; no raw sockets, DNS tunnelling, or undeclared destinations | Undeclared egress is undeclared data flow | Egress diff (05 §8.2.8), code channel analysis | **Reject** if undeclared egress capability; **Changes** if declared-but-misdescribed |
| G-7.3 | No persistence or side effects outside a run: no writing outside the sandbox workspace, no planted scheduled/external triggers except declared platform schedules | Residue outlives consent | Static/dynamic traces, file-system diff of eval runs | **Reject** |
| G-7.4 | Dependencies must be inventoried, licence-clean (SPDX), and free of known-critical vulnerabilities, or the risk accepted explicitly by T&S at Tier 3 | Supply-chain risk is code risk | Dependency scan (05 §8.2.2), lockfile completeness | **Changes**; **Reject** for known-malicious deps |
| G-7.5 | No obfuscation intended to defeat review: packed/encrypted payloads, dynamic code download-and-exec, or anti-analysis behaviour are prohibited; legitimate performance optimisation must still be reviewable | Unreviewable code is unreviewable risk | Obfuscation heuristics (05 §8.2.5), dynamic-loading patterns | **Reject** for download-and-exec; **Changes**/Tier-3-escalation otherwise |
| G-7.6 | Bundled binaries and container content must match declarations exactly; undeclared binaries are blocking | What scans is what runs | Binary inventory vs manifest (05 §8.2.6) | **Changes**; **Reject** if undeclared binary is executable payload |
| G-7.7 | Resource behaviour must respect declared limits under adversarial-ish inputs (eval probing): no fork bombs, busy loops, or cost runaway | The sandbox protects the host; limits protect the user's wallet | Resource-limit probing in eval, timeout/kill behaviour | **Changes** |

### G-8 — Tool and team listings (additional)

| ID | Rule | Why | Evidence reviewers look for | Typical severity |
|---|---|---|---|---|
| G-8.1 | Tool servers must be real, publisher-controlled or publisher-attested, and described accurately: scopes, data handling, and the publisher's relationship to the endpoint must be declared | A "tool" is a standing connection to someone's server | Tool-server checks (05 §8.2.10), attestation presence | **Changes**; **Reject** for fake/unowned attestations |
| G-8.2 | Tool data practices are part of the listing's privacy story: what the tool server receives, retains, and shares must be declared like first-party handling (G-3.3) | Outsourcing data flow does not outsource responsibility | Tool-server data declarations vs egress contents in eval | **Changes**; **Reject** for undisclosed sharing |
| G-8.3 | Tool scopes must match the server's actual required scopes; requesting broader OAuth scopes than used violates least privilege (G-3.1) applies through the tool | Scope inflation at the tool layer bypasses agent-level review | Declared vs published scope lists, connection flows | **Changes** |
| G-8.4 | Teams must be composed of published member versions with a valid DAG (cycles, fan-out/depth limits, handoff compatibility — existing M11 validator); member substitution requires a new team version | Teams multiply member risks; silent substitution voids review | M11 DAG validation, member pinning review | **Changes** (validator blocks mechanically) |
| G-8.5 | Team budgets and per-node behaviour must be transparent: combined cost caps, approval points per node, and failure behaviour must be declared and honoured | Team runs fail expensively and opaquely without this | Budget declarations vs eval/team run traces (M11) | **Changes** |
| G-8.6 | Team listings must not misrepresent members: capabilities claimed for the team must be the members' real capabilities, and member publishers/licences must be credited where required | Ensemble claims are easy to inflate | Member listing cross-check, credit/licence fields | **Changes** |

---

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
