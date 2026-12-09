# Store Guidelines

> **⚠ DRAFT — NEEDS PROFESSIONAL / LEGAL REVIEW BEFORE ANY USE.** This document is a working draft for product planning. It is not legal advice, has not been reviewed by a lawyer or other qualified professional, and must not be relied on as such. Nothing in this document is a claim that AgentStore, any listing, or any publisher complies — or does not comply — with any law, regulation, platform policy (including other stores' rules), accessibility standard, or contractual obligation. **Never claim compliance** in storefront copy, badges, or publisher communications based on this draft.

| Field | Value |
|---|---|
| Version | 0.1.0-draft |
| Date | 2026-12-09 |
| Status | **Draft — requires professional legal/policy review before enforcement.** Not binding on publishers or on AgentStore until that review is complete and a non-draft version is published. |
| Supersedes | — (initial version in this folder) |
| Source | Guideline texts copied unchanged from `docs/portal/06-review-policy.md` §1–§2 (2026-12-09). This file is the canonical home going forward; the copy in 06 is to be replaced with a pointer to this file by the coordinator. Until then, keep the two identical by hand and change this file first. |
| Mirror consumers | Developer Portal, Review Console, public docs render this source identically (see `README.md`) |

**Scope note.** AgentStore does not execute arbitrary uploaded code outside
its sandbox, publishers host declarations rather than remote agents
(`kind = remote` reserved, ADR-0006), and there are no publisher
organisations yet ("publisher" = the authorised publisher account; apply to
authorised members when organisations exist). Guidelines apply to agent,
tool, and team listings and to their versions, metadata, and updates.

**Companion documents.** Review pipeline mechanics (state machine, stages,
rollout, appeals plumbing): `docs/portal/05-release-pipeline.md`. Tier
policy, sampling, strikes, takedown, SLA and appeals policy:
`docs/portal/06-review-policy.md` §3–§10. Where this document and the
pipeline safety mechanics in 05 disagree, **pipeline safety mechanics in
05 win** and this document must be corrected.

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
