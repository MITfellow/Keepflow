# Policy documents — versioning and rendering

> **⚠ DRAFT — NEEDS PROFESSIONAL / LEGAL REVIEW BEFORE ANY USE.** This document is a working draft for product planning. It is not legal advice, has not been reviewed by a lawyer or other qualified professional, and must not be relied on as such. Nothing in this document is a claim that AgentStore, any listing, or any publisher complies — or does not comply — with any law, regulation, platform policy (including other stores' rules), accessibility standard, or contractual obligation. **Never claim compliance** in storefront copy, badges, or publisher communications based on this draft.

This folder is the canonical home for the Store Guidelines and the publisher
agreements ("guidelines as code", Brief §12.7). The same source text is
rendered identically by the Developer Portal, the internal Review Console,
and the public docs — those surfaces are consumers of these files, never
independent copies. If a surface and a file here disagree, the file here
wins and the surface is wrong.

## Files

| File | Contents | Mirror consumers (render this source, do not fork) |
|---|---|---|
| `store-guidelines.md` | Store Guidelines G-1.1…G-8.6 (rules, rationale, evidence, severity) | Developer Portal (Guidelines page), Review Console (guideline picker/findings), public docs (Store Guidelines) |
| `publisher-agreement.md` | Publisher Agreement (kind `publisher_agreement`, gates publishing) | Portal onboarding acceptance flow, public docs (Publisher Agreement) |
| `monetization-addendum.md` | Monetization Addendum (kind `monetization_addendum`) | Portal finance acceptance flow, public docs (Monetization Addendum) |
| `data-processing-addendum.md` | Data Processing Addendum (kind `data_processing_addendum`) | Portal acceptance flow, public docs (Data Processing Addendum) |
| `CHANGELOG.md` | Version table and change history per document | Public docs (Policy changelog) |
| `README.md` (this file) | Versioning rules, DRAFT banner, pointer table | — (internal) |

Agreement kinds and acceptance mechanics are defined in
`docs/portal/01-requirements.md` P-016/P-017 (and P-018 on draft labelling).
The review pipeline mechanics that cite these guidelines live in
`docs/portal/05-release-pipeline.md` and `docs/portal/06-review-policy.md`.

## Duplication note (coordinator action)

`docs/portal/06-review-policy.md` §1–§2 currently contains the same
guideline texts. This folder is now the canonical home. The coordinator
should replace 06's §1–§2 copy with a pointer to `store-guidelines.md`
and delete the duplicated tables, so there is exactly one source. Until
that edit lands, the two copies must be kept identical by hand; any
guideline change is made in `store-guidelines.md` first, then mirrored
into 06 if 06 still carries the copy.

## Versioning

- Each document is versioned independently with semantic versioning:
  `MAJOR.MINOR.PATCH`. Drafts carry a `-draft` suffix (e.g.
  `0.1.0-draft`) and `isDraft: true` in API responses (P-018). A `-draft`
  document is never presented as binding terms.
- **MAJOR** — a change that alters obligations, rights, prohibitions, or
  enforcement outcomes (new/removed guideline, changed severity class,
  changed agreement duties). Triggers re-acceptance under the grace rule
  below (agreements only).
- **MINOR** — a clarifying change that does not alter obligations (new
  evidence examples, tightened wording of the same rule, new non-binding
  guidance).
- **PATCH** — editorial only (typos, formatting, broken links); no
  meaning change. PATCH text edits still require a CHANGELOG entry.
- Guideline IDs (`G-<group>.<n>`) are stable and **never reused**. A
  retired guideline is marked retired with its number kept; a new rule
  gets a new ID. Agreement clauses are numbered within their document and
  follow the same rule.
- Every version bump requires: (1) the version header table at the top of
  the document updated (version, date, status, supersedes), (2) a
  CHANGELOG entry describing what changed and why, and (3) the DRAFT
  banner retained until counsel review is complete (see
  `publisher-agreement.md` §Status).
- Review decisions and findings cite the guideline version they were
  decided under (`guideline_version`), so in-flight reviews are never
  silently re-judged under new text (06 §9.3).
- Agreements: on publish of a new version, a **30-day grace period** runs
  from publish; live listings stay live during grace; after grace expires,
  submissions are blocked until the new version is accepted (P-017).
  Acceptance is recorded immutably with kind + version + typed name +
  checkbox + timestamp + IP + person (P-017), behind step-up
  authentication for the Owner (P-005).

## DRAFT banner

Every file in this folder opens with the banner below, verbatim, before
any content. It is removed from a document only when that document has
completed professional legal/policy review and been published as binding;
the removal is itself a version bump recorded in CHANGELOG.md.

> **⚠ DRAFT — NEEDS PROFESSIONAL / LEGAL REVIEW BEFORE ANY USE.** This document is a working draft for product planning. It is not legal advice, has not been reviewed by a lawyer or other qualified professional, and must not be relied on as such. Nothing in this document is a claim that AgentStore, any listing, or any publisher complies — or does not comply — with any law, regulation, platform policy (including other stores' rules), accessibility standard, or contractual obligation. **Never claim compliance** in storefront copy, badges, or publisher communications based on this draft.
