# Data Processing Addendum

> **⚠ DRAFT — NEEDS PROFESSIONAL / LEGAL REVIEW BEFORE ANY USE.** This document is a working draft for product planning. It is not legal advice, has not been reviewed by a lawyer or other qualified professional, and must not be relied on as such. Nothing in this document is a claim that AgentStore, any listing, or any publisher complies — or does not comply — with any law, regulation, platform policy (including other stores' rules), accessibility standard, or contractual obligation. **Never claim compliance** in storefront copy, badges, or publisher communications based on this draft.

| Field | Value |
|---|---|
| Agreement kind | `data_processing_addendum` (P-016) |
| Version | 0.1.0-draft |
| Date | 2026-12-09 |
| Status | **Draft — requires lawyer review.** Not binding until reviewed and published as a non-draft version. Draft text is labelled `isDraft` in API responses and never renders as binding terms (P-018). |
| Supersedes | — (initial draft) |
| Companions | `publisher-agreement.md`; Store Guidelines G-3, G-8.2; threat model `docs/portal/09-threat-model.md` |

> **Status note for readers:** This addendum describes how personal data is
> intended to be handled and who is responsible for what. Role labels
> (controller/processor) are **proposed** assignments for counsel to
> confirm; this draft makes no legal determination that any party is or is
> not a controller or processor for any law. Bracketed items must be
> decided by qualified counsel.

## 1. Roles (proposed, for counsel to confirm)

- **Platform as processor:** for data that flows through agent runs at a
  publisher's instructions (consumer inputs, run traces, tool calls), the
  platform processes on behalf of the publisher and, where a consumer
  workspace directs the run, on behalf of that workspace. The platform
  does not use run content to train models unless a listing declares
  training use and the applicable terms permit it (G-3.3). `[COUNSEL TO
  CONFIRM role assignments per data flow.]`
- **Publisher as controller:** for consumer data handled by their agents,
  listings, and tool servers, the publisher is proposed as the controller
  who decides purposes and means: what is collected, retention, sharing
  (named), and training use — all declared in the manifest (G-3.3, G-8.2).
  The publisher remains responsible for its tool servers' handling even
  though the platform mediates the calls.
- **Platform as controller:** for account, organisation, billing, and
  security/audit records the platform operates itself, the platform is
  proposed as controller of those records. `[COUNSEL TO COMPLETE:
  controller-side purposes, legal bases, and notices.]`

## 2. Data categories

Categories the platform and publishers may handle, each declared per
listing where it applies: account and membership data; run inputs and
outputs (traces: inputs, steps, tool calls, outputs, cost, duration);
tool-call parameters and results; workspace identifiers (pseudonymised in
analytics, P-121); billing and ledger records; support and report contents;
security/audit logs. Credentials are never handled as chat content:
agents must use the platform vault and tool connections, and secrets are
redacted before display and storage (G-3.4, P-090, P-092). Sensitive
categories (health, biometrics, precise location, financial credential
data, children's data) require explicit declaration and Tier 3 review
(G-3.6); undeclared handling is a Guidelines violation.

## 3. Retention (draft values, for counsel to confirm)

- **Raw run events and traces: 90 days**, then deleted or irreversibly
  aggregated. Traces are exportable under role control with secrets
  redacted during retention (P-090, P-099).
- **Rollups / analytics aggregates: 25 months**, after which they are
  deleted or irreversibly pseudonymised; deleted-workspace data is removed
  from breakdowns (P-128).
- **Security and finance audit records: 7 years by default**
  (configurable), hash-chained, covering agreements, releases, review
  decisions, tokens, webhooks, finance, and support (P-021, P-153).
- **Statements and immutable releases** are preserved under the retention
  policy so financial history stays auditable after account closure
  (P-021).

These periods are draft values. `[COUNSEL TO CONFIRM each period against
applicable law and the publisher's declared retention in listings, which
governs agent-side data within the declared enum.]`

## 4. Analytics disclosure control

Publisher-visible analytics never expose raw workspace IDs, emails, or IP
addresses; workspace identifiers are pseudonymised per organisation and
purpose (P-121). Any breakdown cell based on fewer than **10 distinct
workspaces** is suppressed or merged and labelled `Suppressed (<10)`
(k-anonymity ≥10, P-120); suppression also resists differencing across
filters, exports, and overlapping totals (P-122). Metrics carry sample
size and as-of date, and below-threshold data shows `Not enough runs yet`
rather than a fabricated estimate (P-123). Aggregated review/support themes
follow the same threshold and are never convertible into scores (P-144).

## 5. Sub-processors (placeholder list)

Personal data may be handled by the following sub-processors. This list
must be completed by the operator before any non-draft version is published:

| Sub-processor | Purpose | Data categories | Region |
|---|---|---|---|
| `[TO BE COMPLETED BY OPERATOR/COUNSEL]` | `[purpose]` | `[categories]` | `[region]` |

Changes to this list follow the versioning and grace mechanics in §7;
affected publishers receive notice `[COUNSEL TO COMPLETE: notice period
and objection rights]`. Tool servers declared by publishers are part of
the listing's declared data flow, not platform sub-processors; the
publisher is responsible for naming them (G-3.7, G-8.2).

## 6. Consumer deletion requests

When a consumer (or a workspace acting for them) requests deletion of
their data, the platform must handle the request end-to-end for data it
holds as processor or controller, and must propagate deletion to rollups
by removing or irreversibly pseudonymising the workspace's data (P-128).
Publishers, as proposed controllers for agent-side data, must honour
deletion requests routed to them within `[COUNSEL TO COMPLETE: deadline,
e.g. 30 days]` and confirm completion; the platform tracks each request
with a deadline, owner, and status, and surfaces overdue items to the
responsible party. The webhook `data_deletion.requested` exists for this
flow (P-150). Deletion does not erase records the platform must retain
under §3 (audit, statements, immutable releases); those records are
retained under their own schedules and access remains role-scoped.
`[COUNSEL TO COMPLETE: identity verification for requests, multi-party
deletion (consumer vs workspace vs publisher), and jurisdiction-specific
deadlines and exceptions.]`

## 7. Security measures (summary)

This section summarises intent; the controlling detail is the threat model
(`docs/portal/09-threat-model.md`). Measures include: server-side
authentication and authorisation on every request with tenant isolation;
least-privilege permissions in the sandbox kernel with approval-gating for
high-risk scopes; vaulted credentials referenced by ID, never in manifests,
logs, or UI (P-092); redaction of secrets before display and storage
(P-090); SSRF controls on tool endpoints and webhooks (P-091, P-149);
hash-chained audit with tamper-evident export (P-153, P-154); encrypted
transport and at-rest storage `[COUNSEL/OPERATOR TO COMPLETE: specifics
and standards claimed]`; and no logging of secrets, internal notes, or
personal data beyond the minimum necessary (P-155). This summary is not a
security certification or a compliance claim of any kind.
`[COUNSEL TO COMPLETE: breach notification duties and timelines.]`

## 8. Versions and acceptance

This addendum is versioned like the Publisher Agreement (see `README.md`
§Versioning). On publish of a new version, a 30-day grace period runs;
live listings stay live during grace, and after grace expires submissions
are blocked until the new version is accepted (P-017). Acceptance is
recorded immutably with kind + version + typed name + checkbox + timestamp
+ IP + person (P-017), behind step-up authentication (P-005).

## 9. Status of this draft

Not reviewed by a lawyer; creates no binding terms and no compliance
claims. Role assignments, retention periods, sub-processor list, deletion
deadlines, and breach duties are placeholders for counsel and the operator
to complete before a non-draft version is published.
