# Publisher Agreement

> **⚠ DRAFT — NEEDS PROFESSIONAL / LEGAL REVIEW BEFORE ANY USE.** This document is a working draft for product planning. It is not legal advice, has not been reviewed by a lawyer or other qualified professional, and must not be relied on as such. Nothing in this document is a claim that AgentStore, any listing, or any publisher complies — or does not comply — with any law, regulation, platform policy (including other stores' rules), accessibility standard, or contractual obligation. **Never claim compliance** in storefront copy, badges, or publisher communications based on this draft.

| Field | Value |
|---|---|
| Agreement kind | `publisher_agreement` (gates publishing — P-016) |
| Version | 0.1.0-draft |
| Date | 2026-12-09 |
| Status | **Draft — requires lawyer review.** Not binding until reviewed and published as a non-draft version. Draft text is labelled `isDraft` in API responses and never renders as binding terms (P-018). |
| Supersedes | — (initial draft) |

> **Status note for readers:** This is a plain-language working draft. It
> describes how we intend the relationship to work. It is not legal advice
> and has not been reviewed by a lawyer. Bracketed items such as
> `[TO BE COMPLETED BY COUNSEL]` must be decided by qualified counsel before
> this agreement is offered for acceptance.

## 1. Who is agreeing

This agreement is between AgentStore ("we", "us", "the platform") and the
publishing organisation ("you", "the publisher") identified by the
organization account that accepts it. Acceptance is by the organisation
Owner, with step-up authentication (P-005). Individual members act within
the roles the organisation gives them; the organisation remains responsible
for the acts of its authorised members on the platform.

## 2. What this agreement covers

Definitions used in plain words:

- **Listing** — the public storefront entry for an agent, tool, or team,
  identified by an immutable slug.
- **Version / release** — an immutable snapshot of a listing's manifest,
  content, and assets. Once submitted, a version does not change; fixes
  are new versions.
- **Manifest** — the structured declaration of what a version does: its
  capabilities, permissions, data handling, pricing, and limits.
- **Guidelines** — the Store Guidelines (`store-guidelines.md`), which
  state what listings must do and how review findings are graded.
- **Sandbox** — the isolated environment agents run in. Agents never run
  outside it, and this agreement does not change that.

## 3. Your obligations as a publisher

1. **Tell the truth in the listing.** Capabilities, integrations,
   languages, prices, and outcomes you claim must be true of the version
   you submit and demonstrable on its example tasks. This includes honest
   `limitations`: if the agent can fail or is unsuitable for a use, say so
   plainly (G-2.1, G-1.7).
2. **Declare permissions and data handling completely.** Every permission
   must be necessary, narrowly patterned, and justified in plain language.
   Data practices — what is collected, how long it is kept, who else
   receives it (named), and whether it is used for training — must match
   what the agent and its tool servers actually do (G-3.1, G-3.3, G-8.2).
3. **Never ask users for secrets.** Agents must not ask anyone to paste
   passwords, API keys, or other secrets into chat or output. Credentials
   go through the platform vault and tool connections only (G-3.4).
4. **Do not manipulate users or results.** No fake ratings or reviews, no
   invented install counts or awards, no hidden functionality, no bait
   pricing, and no dark patterns such as fake urgency or manufactured
   errors that prompt payment (G-2.2, G-2.3, G-2.4, G-2.5).
5. **Be who you say you are.** Your display name, support contacts, and
   claimed affiliations must be accurate. Do not imply endorsement by
   AgentStore or anyone else without a basis (G-2.6).
6. **Only publish what is yours to publish.** Code and assets must be
   original or properly licensed; third-party components carry their
   licences, declared per component. Do not impersonate other publishers
   or copy their listings (G-6).
7. **Keep the sandbox boundary.** Agents run only inside the sandbox,
   egress only to declared destinations, and nothing persists outside a
   run except through declared platform features (G-7).
8. **Cooperate with refunds and reviews.** Do not obstruct platform
   refunds for failed or revoked versions, interfere with billing records,
   or evade review decisions by re-registering (G-5.6).

A fuller statement of these duties, with the evidence reviewers look for
and typical severity of each finding, is in the Store Guidelines. Where
this agreement and the Guidelines differ on an obligation, the stricter
requirement applies until counsel review resolves the conflict.

## 4. Our rights: review, suspension, and revocation

We review submissions before they are listed. Listing is never automatic
promise: a version may be approved, changes may be requested, or it may be
rejected, with findings citing the guideline IDs and evidence relied on
(see the pipeline and review-policy documents).

We may suspend or revoke a listed version where the criteria in the
review policy are met — for example confirmed malware or credential theft
(immediate revoke), or credible serious signals under investigation
(suspend-then-decide). Suspension and revocation stop new runs, remove the
version from search and the catalog, and show installed copies as
unavailable. We will notify you with the reason, the guideline IDs where
safe to share, and the appeal path, except where notice must briefly be
delayed for an active security or legal investigation; any delay is
time-boxed, approved internally, and recorded. Appeals are decided by a
reviewer other than the original decision-maker. The full mechanics,
including strikes and time limits, are policy documents, not promises in
this draft; counsel must confirm which parts become contractual
commitments. `[COUNSEL TO CONFIRM: notice periods, cure rights, and appeal
consequences that bind the platform.]`

## 5. Intellectual property and the listing licence

You keep ownership of your code and content. By submitting a version you
give AgentStore a non-exclusive, worldwide, royalty-free licence `[COUNSEL
TO CONFIRM SCOPE AND TERM]` to store, copy, scan, sign, index, display,
and distribute that version and its listing assets (name, description,
screenshots, icons) solely to operate the store, run review and safety
checks, and honour pinned installations. This licence does not transfer
ownership and does not authorise uses unrelated to operating the store.
Third-party open-source components remain under their own licences, which
you must declare (G-6.3). If you withdraw a version, the licence for new
distribution ends promptly `[COUNSEL TO CONFIRM: retention for pinned
installs, audit, and legal holds]`, while records needed for audit and
dispute history are retained as described in §7.

## 6. Charges

Prices you set are declared in the version's manifest as integer
minor-unit amounts with a currency, and are the only price source shown
to users (P-100, P-116). Platform fees, reserves, payouts, refunds, and
tax handling are governed by the Monetization Addendum
(`monetization-addendum.md`), where the applicable values are set by
operator configuration. Nothing in this draft is a fee schedule or a
commercial offer.

## 7. Term, termination, and records

This agreement takes effect when the organisation Owner accepts the
published version (§8) and continues until terminated under this section.
Either party may terminate `[COUNSEL TO COMPLETE: notice period and
effects]`. Termination stops new submissions and ends the listing licence
for new distribution as described in §5; it does not erase records. We
retain security and finance audit records for 7 years by default, and
immutable releases and issued statements are preserved under the
retention policy, so history stays honest even after an account closes
(P-021, P-153). `[COUNSEL TO COMPLETE: data return/deletion on
termination, survival of clauses.]`

## 8. Versions and acceptance

This agreement is versioned (see `README.md`). When a new version is
published, a 30-day grace period runs from publish: listings already live
stay live during grace, and after grace expires submissions are blocked
until the new version is accepted (P-017). Acceptance is recorded as an
immutable record of: agreement kind, version, typed name, checkbox,
timestamp, IP address, and the person who accepted (P-017), made by the
Owner behind step-up authentication (P-005, P-016). Acceptance of this
agreement gates submission and publishing: an organisation without a
current acceptance is blocked from submitting or publishing (P-016).

## 9. Governing law and disputes

Governing law: `[TO BE COMPLETED BY COUNSEL]`. Forum and dispute process:
`[TO BE COMPLETED BY COUNSEL]`. Nothing in this draft states or implies
where disputes will be heard or which law applies.

## 10. Status of this draft

This document has not been reviewed by a lawyer. It creates no binding
terms, no compliance claims, and no reliance rights until a reviewed,
non-draft version is published and accepted under §8. Open items for
counsel are collected in the return note accompanying this draft
(governing law, termination mechanics, licence scope, notice/cure rights,
and the Guidelines conflict rule in §3).
