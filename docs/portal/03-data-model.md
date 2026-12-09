# Portal data model — Developer Portal (`/dev/v1`)

Status: planning draft (docs only; no migrations yet). This document extends the
platform data model in `docs/03-data-model.md` for the publisher-side Developer
Portal. It does **not** replace that document: consumer-side tenancy, ledger,
audit-chain and retention rules there remain in force. Where this document and
`docs/03-data-model.md` disagree about *new* portal entities, this document
wins; where they disagree about *existing* tables, the existing schema wins
and the portal adapts.

Conventions used below (apply to every table unless stated otherwise):

- Primary keys: `id uuid DEFAULT gen_random_uuid()`. Timestamps:
  `created_at timestamptz NOT NULL DEFAULT now()`,
  `updated_at timestamptz NOT NULL DEFAULT now()` (mutable tables only).
- Money: `bigint` integer minor units + `currency char(3)` (ISO 4217), never floats.
- Identifiers from clients (slugs, semvers) are `text` with CHECK constraints;
  Unicode normalized to NFC at the boundary (Zod, `packages/contracts`).
- Editable aggregates carry `version int NOT NULL DEFAULT 1` for optimistic
  concurrency (`ETag`/`If-Match`, see `04-dev-api.md`).
- `org_id` = `organization_id uuid` FK → `organizations(id)`. Nullable only on
  pre-existing platform/operator rows during backfill (see §1).
- RLS: every org-scoped table gets
  `USING (organization_id = current_setting('app.org_id', true)::uuid)` plus a
  `WITH CHECK` clause; the API sets `app.org_id` per request after resolving
  membership server-side. Platform-global tables have no org policy and are
  writable only by operator/service roles. Append-only tables additionally
  `REVOKE UPDATE, DELETE` from the app role (DB triggers as backstop are a
  portal-migration deliverable — verified none exist today, see §7).
  ⚠️ Verified 2026-12-09: `docs/03-data-model.md` §2 states workspace RLS
  policies exist, but no `CREATE POLICY` / `app.workspace_id` was found in
  `apps/api/drizzle/*.sql`. Treat RLS-on-new-tables as a deliverable of
  migration 0017+, and audit the workspace tables in the same migration
  (see Open questions, `04-dev-api.md`).

---

## 1. Org tenancy layered onto the existing platform

**Decision: organizations are a new publisher-side tenant, not a rename of
workspaces.** Existing `workspaces` remain the consumer tenant (installations,
grants, runs, wallet). A user may belong to both: consumer of agents in a
workspace, publisher of agents in an organization. The two memberships are
independent; org membership is never implied by workspace membership (same
rule as `docs/03-data-model.md` §2, extended).

Migration strategy (numbered after the applied 0000–0016; each migration is
reversible with a matching `down`, idempotent under retry):

| Step | Migration | Change |
|---|---|---|
| 1 | `0017_portal_orgs_identity.sql` | Create `organizations`, `organization_members`, `organization_invitations`, `publisher_profiles` (new ER), `domain_verifications`, `publisher_agreements`, `agreement_acceptances`, `tax_profiles`, `payout_accounts`, `api_tokens`, `trusted_publishers`, `sso_connections`. `organization_id` lives **only on the `listings` wrapper** (§3; Q2 decided, see §3): `publisher_profiles.organization_id UNIQUE` is the publishers-side org link. Do **not** stamp `organization_id` on all four backing tables (`publishers`/`agents`/`tools`/`teams`) — agents/tools/teams are kind payloads behind the unified Listing identity. **No backfill claims**: operator-created listings keep `organization_id IS NULL` (= platform-owned) until an operator explicitly assigns them. RLS policies for all new org tables; `app.org_id` GUC wired in API. |
| 2 | `0018_portal_catalog.sql` | Create listing/review/studio tables (§3–§5) and extend `agent_versions.state` to the canonical 18-state machine (§4 — **no parallel `releases` table**; "Release" is the API name for a version row). No changes to consumer read paths. |
| 3 | `0019_portal_money.sql` | Create money tables (§6); add `ledger_accounts` rows per account kind (§7) via idempotent inserts. No changes to existing ledger posting code paths except new account kinds. |
| 4 | `0020_portal_engagement.sql` | Create engagement tables (§8); extend `audit_events` usage via new `organization_id` column (nullable, platform events stay NULL). |

Rules for the whole sequence:

- Additive only in `up`: new tables, nullable columns, new indexes
  (`CREATE INDEX CONCURRENTLY` where the table is hot). `NOT NULL` is added
  only after a backfill migration has populated the column, in a later migration.
- Every migration ships with its `down` and runs in CI against a populated
  copy (row counts + checksums asserted), per `docs/03-data-model.md` §5.
- Existing uniques do not change: `agents(slug)`, `agent_versions(agent_id,
  version)` remain authoritative. Portal slugs/namespaces must satisfy them,
  not parallel them.
- Dual-write is **not** planned. Portal writes go to the new tables; promotion
  to the storefront happens through `PublishedSnapshot` (§3), which the
  existing catalog read path can adopt incrementally. Consumer tables
  (`agents`, `agent_versions`, …) are populated by the existing pipeline
  (admin CLI today; the portal LIVE transition writes the same version rows later).

## 2. Identity / organization

### `organizations`
Publisher tenant. Fields: `id`, `name text NOT NULL`, `slug text NOT NULL`
(unique, lowercase `[a-z0-9-]{2,60}`), `country_region char(2) NOT NULL`,
`status enum(active|closed) DEFAULT active` (organization status is separate:
`active|closed` only — no `suspended` here), `verification_state
enum(unverified|pending|verified|rejected|revoked|suspended) DEFAULT unverified`
(canonical 6-state verification lifecycle), `created_by
uuid FK→users`. Indexes: `slug` unique. RLS both ways. Retention: retained
while any listing/money row exists; closure anonymizes display name, keeps
financial/audit rows (mirrors user-deletion rule in `docs/03` §3).

### `organization_members`
`id`, `organization_id NOT NULL`, `user_id FK→users NOT NULL`, `role
enum(owner|admin|developer|analyst|support|billing|readonly) NOT NULL`
(canonical 7 roles), `joined_at`, `disabled_at` (SSO/manual deprovisioning,
§2 `sso_connections`; checked per request, history retained).
Unique `(organization_id, user_id)`. Index `(user_id)`. At least one `owner`
must remain (deferred trigger: cannot demote/remove the last owner).
RLS: org-scoped. Capability matrix (server-side only; portal UI state is not
authoritative; denied by default):

| Capability | owner | admin | developer | analyst | support | billing | readonly |
|---|---|---|---|---|---|---|---|
| Org settings, members, closure/ownership | ✓ | ✓ (not closure/ownership transfer) | — | — | — | — | — |
| Listings/releases CRUD + submit, signing keys, API tokens | ✓ | ✓ | ✓ | — | — | — | — |
| Support threads/messages | ✓ | ✓ | ✓ (own listings) | — | ✓ | — | read |
| Analytics read | ✓ | ✓ | ✓ | ✓ | — | ✓ | read |
| Finance read: earnings, statements, payouts, tax status | ✓ | ✓ | — | — | — | ✓ | — |
| Payout mutation, payout-account change, tax edit | ✓ + step-up | — | — | — | — | ✓ + step-up | — |
| Agreement acceptance (gates publishing) | ✓ | ✓ | — | — | — | — | — |

**Finance visibility (canonical):** earnings/statements/payouts/tax **read** =
`owner`, `admin`, `billing`; payout **mutation** = `billing` or `owner` plus
step-up re-authentication. No other role may read finance data or mutate payouts.

### `roles` / permissions (no table)
Role→permission mapping is application code + tests (denied-by-default),
not a user-editable table, in v1. Custom roles are a follow-up ADR.

### `organization_invitations`
`id`, `organization_id NOT NULL`, `invited_by uuid NOT NULL`, `email citext
NOT NULL`, `role enum(owner|admin|developer|analyst|support|billing|readonly)
NOT NULL` (canonical 7), `token_hash bytea NOT NULL` (only the
hash is stored; the token is shown once), `expires_at NOT NULL` (7 days),
`accepted_at`, `revoked_at`. Unique partial: one live invitation per
`(organization_id, email)` where `revoked_at IS NULL AND accepted_at IS NULL`.
Index `(organization_id, expires_at)`. Retention: deleted 90d after expiry/
revocation/acceptance.

### `publisher_profiles` — replaces/augments existing `publishers`
The existing `publishers` table (id, slug, name, verified, bio, website_url)
is the public storefront identity. Portal adds one profile per organization
that publishes: `id`, `organization_id UNIQUE NOT NULL`, `publisher_id
FK→publishers UNIQUE NOT NULL`, `support_url text`, `contact_url text`,
`status_page_url text`, `verification_record_id FK→verification_records`.
Existing `publishers.verified` boolean becomes a *projection* of
`verification_records` (derived, never client-set); the boolean is kept until
consumer reads migrate, then dropped in a later migration. RLS: org-scoped
read for members, public read of the linked `publishers` row only.

### `domain_verifications`
Proves control of the namespace domain. `id`, `organization_id NOT NULL`,
`domain text NOT NULL` (lowercase, punycode, no port/path/userinfo),
`method enum(dns_txt|http_file|email) DEFAULT dns_txt`, `token text NOT NULL`
(one-time challenge), `state enum(pending|verified|failed|expired)`,
`verified_at`, `expires_at` (challenge TTL 72h; verification itself does not
expire while the DNS record stands — re-checked nightly), `last_checked_at`.
Unique `(organization_id, domain)`. Index `(domain)` (global uniqueness of a
verified domain across orgs is enforced in service + partial unique index
where `state='verified'`). See invariant I1 (§9).

### `verification_records` (append-only)
Every verification decision, incl. manual review outcomes: `id`,
`organization_id NOT NULL`, `kind enum(domain|identity|business|manual)`,
`decision enum(granted|denied|revoked)`, `subject_ref text` (domain or doc
ref — **never PII payload**), `decided_by text` (`system` or operator id),
`evidence_summary text` (operator-authored, no secrets/PII),
`supersedes_id FK→verification_records`, `created_at`. Immutable: INSERT-only
role grants; corrections are new rows superseding old ones. Retention:
retained; subject anonymized on org closure.

### `agreements` + `agreement_acceptances`
`agreements`: `id`, `kind enum(publisher_agreement|monetization_addendum|
data_processing_addendum)`, `version text NOT NULL`, `body_md text NOT NULL`
(rendered through sanitizer), `effective_at`, `retired_at`. Unique
`(kind, version)`. `publisher_agreement` gates publishing;
`monetization_addendum` gates money features; `data_processing_addendum`
gates personal-data handling. `tax_form` is **not** an agreement kind — it is
an artifact carried on `tax_profiles.form_state` (§2 below).
`agreement_acceptances`: `id`, `organization_id NOT NULL`, `agreement_id NOT
NULL`, `kind enum(publisher_agreement|monetization_addendum|
data_processing_addendum) NOT NULL` (typed name, snapshotted at acceptance),
`version text NOT NULL` (snapshotted at acceptance), `accepted_by uuid NOT
NULL`, `accepted_at NOT NULL` (timestamp), `ip_hash bytea` (IP recorded,
hash only), `user_agent_hash bytea`. Unique `(organization_id, agreement_id)`.
Immutable append-only. A new agreement version blocks **new submissions**
until accepted (grace/withdrawal window shown to the publisher); **live
listings are unaffected** (checked server-side at submit/publish time).

### `tax_profiles`
`id`, `organization_id UNIQUE NOT NULL`, `tax_id_type enum(ein|gstin|vat|other)
NOT NULL`, `tax_id_encrypted bytea NOT NULL` (envelope-encrypted, key in
secret manager — never plaintext, never logged), `legal_name text NOT NULL`,
`country char(2) NOT NULL`, `withholding_rate_bps int DEFAULT 0`,
`form_state enum(missing|submitted|accepted|rejected)`, `updated_at`.
RLS: finance-visible roles (`owner`/`admin`/`billing`) read profile/tax
status; tax **edit** is `billing` or `owner` + step-up (see capability
matrix). Column-level grants restrict the encrypted column to the service
role (never returned decrypted to any role). Retention: retained per financial
obligation; key destruction on org closure + retention expiry.

### `payout_accounts`
`id`, `organization_id NOT NULL`, `label text NOT NULL`, `method
enum(bank_transfer|upi|other) NOT NULL`, `destination_encrypted bytea NOT
NULL` (same envelope rules as tax profile), `currency char(3) NOT NULL`,
`is_default boolean DEFAULT false`, `state enum(active|disabled)`.
Partial unique: at most one `is_default` per org. Index `(organization_id)`.
Same access rules as `tax_profiles`.

### `api_tokens` (publisher-scoped; distinct from consumer workspace tokens)
`id`, `organization_id NOT NULL`, `created_by uuid NOT NULL`, `name text
NOT NULL`, `token_hash bytea UNIQUE NOT NULL` (SHA-256 of the presented
token; the token itself is shown once at creation), `scopes text[] NOT NULL`
(allow-listed enum, e.g. `listings:write`, `releases:write`, `analytics:read`,
`money:read`, `webhooks:write`), `expires_at` (required, ≤12 months),
`last_used_at`, `revoked_at`. Index `(organization_id)`. Revocation is
immediate (checked per request); tokens never bypass org-membership checks
for session-only actions (billing edits, member admin) unless the scope set
includes them. **Note:** `docs/03-data-model.md` §1.1 also sketches
workspace-scoped `api_tokens`; consumer tokens and publisher tokens must not
share a table with ambiguous scope — publisher tokens live here; if consumer
tokens ship later they get their own table (OPEN QUESTION Q4).

### `trusted_publishers`
Allow-list for expedited review: `id`, `organization_id UNIQUE NOT NULL`,
`tier enum(standard|trusted|partner) DEFAULT standard`, `granted_at`,
`granted_by text`, `revoked_at`, `revocation_reason text`. Operator-written
only. Effect: **priority input only (SLA/sampling), never lowers tier**
(cross-ref `06-review-policy.md` §3/§4; not a bypass of automated checks);
trust copy on the storefront must still follow §7.2 I-list rules.

### `signing_keys`
Publisher signing identities for package manifests (pairs with
`docs/05-agent-package-spec.md` §4 pipeline): `id`, `organization_id NOT NULL`,
`key_id text NOT NULL` (publisher-chosen, unique per org), `public_key text
NOT NULL` (Ed25519 SPKI/base64), `algorithm text NOT NULL DEFAULT 'ed25519'`,
`state enum(pending_trust|trusted|revoked) DEFAULT pending_trust`,
`trusted_at`, `revoked_at`, `fingerprint text NOT NULL` (SHA-256 hex of SPKI).
Unique `(organization_id, key_id)`. Private keys never leave the publisher;
the platform stores public keys only. Operator trust/revocation mirrors the
admin-CLI `keys trust|revoke` flow.

### `sso_connections`
Enterprise SSO (SAML/OIDC) per org: `id`, `organization_id NOT NULL`,
`protocol enum(saml|oidc) NOT NULL`, `issuer_url text NOT NULL` (https, no
credentials), `client_id text`, `client_secret_encrypted bytea`,
`idp_metadata_url text`, `domain_hint text` (email domain → org routing),
`jit_enabled boolean NOT NULL DEFAULT false`, `default_role
enum(owner|admin|developer|analyst|support|billing|readonly) NULL` (configured
JIT default role; required when `jit_enabled`), `state
enum(draft|active|disabled)`, `last_test_at`, `last_test_result text`.
Unique `(organization_id, protocol)`; partial unique on `domain_hint` where
active. Secrets: envelope-encrypted, service-role column access.
**JIT provisioning (canonical):** after domain proof (a `verified`
`domain_verifications` row matching the authenticated email domain, plus an
active connection whose `domain_hint` matches), SSO login **creates**
`organization_members` membership with the configured `default_role` and
revokes nothing else. **Deprovisioning** (SCIM or manual) **disables**
membership (`disabled_at` set, sessions/tokens revoked; history retained) —
it never deletes the row. SSO does **not** replace invitations for
non-domain emails: a user whose email domain is not proven/onboarded must
still accept an `organization_invitations` invite.

## 3. Catalog — publisher view

Existing tables stay canonical for consumers: `agents` (slug identity),
`agent_versions` (immutable content + manifest `jsonb`), `tools`, `teams`,
`publishers`. The portal adds publisher-workspace entities around them.
**Tenancy decision (canonical; aligns `04-dev-api.md` Q2 — decided here):**
unified Listing identity — `organization_id` exists **only on the `listings`
wrapper**. Agents/tools/teams are kind payloads behind `listings`
(`publishers` links to orgs via `publisher_profiles.organization_id`).
`organization_id` is **not** stamped on all four backing tables. A
**Listing** is the publisher-facing umbrella for exactly one of
{agent, tool, team}.

### `listings`
`id`, `organization_id NOT NULL`, `kind enum(agent|tool|team) NOT NULL`,
`agent_id FK→agents UNIQUE` (set iff kind=agent; CHECK enforces),
`tool_id FK→tools UNIQUE`, `team_id FK→teams UNIQUE`, `namespace text NOT
NULL` (verified domain or platform namespace `org:<slug>`), `local_machine_name
text NOT NULL` (unique per org+kind), `created_by uuid NOT NULL` (+audit cols).
**No stored listing state.** Listing state is **DERIVED from the live
release/snapshot** (§3 `published_snapshots`, §4): a live snapshot row ⇒
listed/live; live release `suspended` ⇒ suspended; no live release ⇒
pre-live/unlisted. It is never stored independently (no listing `state`
enum), so it can never drift from the version row that is actually live.
Unique `(organization_id, kind, local_machine_name)`. Index `(namespace)`.
RLS org-scoped. The storefront never reads `listings` directly — see
`published_snapshots`.

### `listing_drafts`
Autosave working copy: `id`, `listing_id FK UNIQUE NOT NULL`, `organization_id
NOT NULL`, `payload jsonb NOT NULL` (manifest-shaped, validated by
`packages/contracts` on every save; manifest schema remains the single
source of truth — see `docs/05`), `version int NOT NULL DEFAULT 1`
(optimistic concurrency), `updated_by uuid NOT NULL`, timestamps. One row per
listing. Retention: deleted on archive + 90d; never published directly.

### `listing_localizations`
`id`, `listing_id NOT NULL`, `organization_id NOT NULL`, `locale char(5
BCP-47) NOT NULL`, `name text`, `tagline text`, `description text` (sanitized
on render; stored as provided, never executed as HTML), `state
enum(draft|published_snapshots only)`. Unique `(listing_id, locale)`.
Localized `PublishedSnapshot` rows carry the locale forward; default locale
`en` falls back from the draft payload. No machine-translation claims.

### `listing_assets`
Images/icons/screenshots/video refs: `id`, `listing_id NOT NULL`,
`organization_id NOT NULL`, `kind enum(icon|screenshot|video|banner)`,
`storage_key text NOT NULL` (object storage; content-addressed),
`content_type text NOT NULL`, `size_bytes bigint NOT NULL`, `sha256 text NOT
NULL`, `alt_text text`, `license_attestation boolean NOT NULL DEFAULT false`,
`state enum(uploading|scanning|ready|rejected|deleted)`,
`scan_id text` (links virus/type-sniff result). Partial unique: one `icon`
per listing where state != deleted. Index `(listing_id, kind)`. Upload
protocol in `04-dev-api.md` §5. Retention: object deleted with listing
archive + 90d (tombstone per I1-family rules).

### `published_snapshots` (immutable storefront projection)
The only rows storefront/search read. Created atomically at **LIVE** (100%
rollout complete, or scheduled-immediate go-live reaching `live` per
`05-release-pipeline.md` T25) — **NOT at approval**: an `approved`/
`scheduled`/`rolling_out` release has no snapshot and is storefront-invisible.
`id`, `listing_id NOT NULL`, `organization_id NOT NULL`, `listing_release_id
FK→agent_versions NOT NULL` (the release = version row, §4), `locale char(5) DEFAULT 'en'`, `payload jsonb NOT NULL`
(validated manifest + listing fields, complete copy), `content_hash text NOT
NULL` (SHA-256 canonical JSON), `published_at timestamptz NOT NULL`,
`superseded_at`. Unique `(listing_id, locale)` where `superseded_at IS NULL`
(one live snapshot per listing+locale). Immutable: INSERT-only; supersede =
new row + `superseded_at` set by trigger/service on the old row (the single
allowed UPDATE, via dedicated function). Retention: retained for audit/replay;
storefront shows only live rows. See invariant I4.

### `namespaces` + tombstones
`id`, `organization_id NULL` (NULL = platform-reserved), `name text UNIQUE
NOT NULL` (verified domain or `org:<slug>`), `kind enum(domain|platform)`,
`state enum(active|tombstoned|released)`, `tombstoned_at`, `tombstone_until`
(tombstoned_at + 12 months). On tombstone the name is unclaimable; on release
after 12 months a new claim starts a fresh verification (I1). Index `(name)`.

### `preview_channels`
Private testing channels per listing: `id`, `listing_id NOT NULL`,
`organization_id NOT NULL`, `name text NOT NULL`, `channel_token_hash bytea
(opaque invite token)`, `created_by uuid NOT NULL`, `revoked_at`. Unique
`(listing_id, name)`. Storefront-invisible; channel installs pin an exact
release (§4).

### `preview_testers`
`id`, `channel_id FK→preview_channels NOT NULL`, `organization_id NOT NULL`,
`user_id FK→users`, `external_email_hash bytea` (exactly one of user_id /
email_hash set — CHECK), `invited_by uuid NOT NULL`, `accepted_at`,
`revoked_at`. Unique partial per channel on `user_id` / `email_hash`.
Access enforced server-side; tester tokens cannot install non-preview
releases.

### `listing_waitlists` (portal) vs existing `waitlist`
Existing consumer `waitlist` table (marketing interest) is unrelated and
unchanged. Portal table is named **`listing_waitlists`** (distinct table,
distinct namespace — never joined to or confused with consumer `waitlist`).
Portal waitlist = demand signal per listing:
`id`, `listing_id NOT NULL`, `organization_id NOT NULL` (owner of the listing),
`email_hash bytea NOT NULL`, `locale char(5)`, `created_at`, `notified_at`.
Unique `(listing_id, email_hash)`. PII: hash only; notify-once semantics;
deleted on request or 24 months.

## 4. Releases, review, rollout

### `releases` (portal API name for the `agent_versions` row — no parallel table)
**Mapping note (canonical):** the 18 states below live **on the
`agent_versions` row** (extended in 0018). There is **no parallel `releases`
table**; "Release" in `/dev/v1` is the API name for a version row of a
listing. Listing state is **DERIVED** from the live release/snapshot
(§3), never stored independently.

`id` (= `agent_versions.id`), `listing_id NOT NULL`, `organization_id NOT
NULL`, `kind` denormalized from listing (CHECK matches), `semver text NOT
NULL`, `state
enum(draft|submitted|validating|scanning|evaluating|in_review|approved|
changes_requested|rejected|scheduled|rolling_out|live|withdrawn|superseded|
rolled_back|suspended|revoked|removed)`
(canonical 18-state machine, `05-release-pipeline.md` §3–§4),
`manifest jsonb NOT NULL` (validated snapshot; for kind=agent this **is**
`agent_versions.manifest`), `content_hash text NOT NULL`, `changelog text
NOT NULL DEFAULT ''`, `attempt int NOT NULL DEFAULT 0`, `submitted_at`,
`decided_at`, `suspended_from text NULL` (`live|rolling_out|scheduled` when
suspended), `revoked_from text NULL`, `created_by uuid NOT NULL`, timestamps,
`version int` (row version for state transitions).
Unique `(listing_id, semver)`.

**Semver / editability rules (canonical, `05` §6/T19):**

- New content requires a **strictly greater** semver than every prior
  release of the listing (strict semver, no leading `v`; service check +
  DB trigger using a semver-sortable key column `semver_sortkey text`
  generated at insert). **Same semver + different hash after a final state
  = conflict** (409), never a silent overwrite.
- **Editable only in `draft` and `changes_requested`.** `changes_requested`
  = same-version resubmit allowed: hash changed **or** publisher explicitly
  re-affirms the unchanged hash with a response to every finding; the edit
  creates a new hash on the **same version** via the resubmit path (`05`
  T19, `attempt++`, fresh pipeline run).
- **Immutable once submitted** (`submitted` onward): content columns locked
  by trigger (same pattern as existing `agent_versions` immutability);
  state transitions only via the single state-machine module (`05` §17).
- `rejected`/`withdrawn` (after approval)/`withdrawn`-final/`superseded`/
  `rolled_back`/`revoked`/`removed` are **terminal for that version** —
  new content needs a strictly greater semver. Sole exits: appeal-overturn
  of `rejected` → `in_review` same hash (`05` T21) and appeal restoration
  of `revoked` → `revoked_from` (`05` T34). (No blanket "rejected semvers
  cannot be reused" / "rejected → new draft only" rule.)

At most one release per listing may be `in_review` at a time (partial
unique index). Live-channel rule: see I3.

State machine (single module, `05` §4 T01–T34; anything not in that table
is illegal): main path `draft → submitted → validating → scanning →
evaluating → in_review → approved → scheduled → rolling_out → live`;
side exits `changes_requested` (resubmit T19), `rejected` (terminal*, T21
appeal exit only), `withdrawn`, `superseded` (at successor `live`, T27),
`rolled_back` (T28), `suspended` (T29; restore T30 to `suspended_from`),
`revoked` (T31; sole exit T34), `removed` (T32). `rolling_out` carries an
`active|paused` sub-status field, not extra states. Approval expires after
**90 days** if not `scheduled` → back to `in_review` (`05` T23).

### `release_artifacts`
Uploaded package payload: `id`, `release_id NOT NULL`, `organization_id NOT
NULL`, `kind enum(package|manifest_only|asset_bundle)`, `storage_key text NOT
NULL`, `sha256 text NOT NULL`, `size_bytes bigint NOT NULL` (≤512 MiB enforced
at upload + CHECK), `content_type text NOT NULL`, `scan_state
enum(pending|scanning|passed|blocked|failed)`, `scan_summary jsonb`, `uploaded_by
uuid NOT NULL`, timestamps. Unique `(release_id, kind)` for package;
content-addressed storage key makes duplicate uploads idempotent.
Retention: artifacts of approved releases retained; draft artifacts deleted
90d after release terminal state.

### `release_checks`
Automated gate results: `id`, `release_id NOT NULL`, `organization_id NOT
NULL`, `check_kind enum(manifest|semver|scan|permissions|signing|eval|
compatibility|policy)`, `status enum(pending|running|passed|failed|skipped|
error)`, `detail jsonb` (safe codes + plain-language summary; no internals),
`checker_version text`, `started_at`, `finished_at`, `attempt int`.
Unique `(release_id, check_kind, attempt)`. Latest attempt wins for display.
Checks run in isolated workers (§5 of `04-dev-api.md`); a release cannot
enter `in_review` with any required check `failed|error`.

### `rollout_plans` + `rollout_steps`
`rollout_plans`: `id`, `release_id UNIQUE NOT NULL` (FK→`agent_versions`),
`organization_id NOT NULL`,
`state enum(planned|rolling|paused|completed|rolled_back|halted)`,
`strategy enum(immediate|staged_percent)`, `created_by`,
timestamps. `workspace_allowlist` is **not** a rollout strategy — it is a
preview-channel mechanism (`preview_channels`/`preview_testers`, §3;
cross-ref `05` §12) and is removed/relabelled as such here.
`rollout_steps`: `id`, `plan_id NOT NULL`, `seq int NOT NULL`,
`target jsonb NOT NULL` (`{"percent": 1|5|25|50|100}` for staged rollout —
never raw PII/workspace lists), `state enum(pending|active|done|skipped)`,
`activated_at`, `completed_at`. Unique `(plan_id, seq)`. Exactly one live
plan per release; pause/resume/rollback are state transitions (audited),
never row rewrites.

**Canonical staged rollout (`05` §10.2):** steps 1/5/25/50/100 bucketed by
stable workspace hash `bucket = H(workspace_id, agent_id, version_id) mod
100` (in at step *p* iff `bucket < p`; deterministic + monotonic, fresh per
version), with minimum dwells 24h (1%), 24h (5%), 48h (25%), 48h (50%), then
100% completion + green guardrails → `live`. Approval validity is **90
days** to `scheduled` (`05` T23). **Snapshot is created at LIVE** (100%
rollout or scheduled-immediate go-live), NOT at approval (§3). **Rollback
(T28)** = snapshot pointer revert to the previous live release +
`superseded → live` reactivation transition (guarded, audited); the rolled
back version → `rolled_back` (terminal). It is **NOT** a new-higher-semver
re-approval. "Live" for storefront visibility = the release in state
`live` whose snapshot is the live row (I3).

### `review_cases`
Queue item per submission: `id`, `release_id UNIQUE NOT NULL`
(FK→`agent_versions`), `organization_id NOT NULL`, `priority int DEFAULT 0`,
`assignee text` (operator id or NULL),
`state enum(queued|claimed|waiting_on_publisher|decided)`,
`tier enum(tier1|tier2|tier3) NOT NULL` (computed at `in_review` entry from
`06` §3.1; raise-only mid-review, never lowered),
`quorum_reviewers_required int NOT NULL` (Tier 1: 0/system, Tier 2: 1,
Tier 3: 2 independent provisionals),
`quorum_reviewers_met int NOT NULL DEFAULT 0`,
`checklist_version text NULL` (Tier 3 security checklist version; NULL
pre-Tier-3), `tier_inputs jsonb NOT NULL` (snapshot of the `06` §3.1 tier
inputs that produced `tier`),
`claimed_at`, `decided_at`, timestamps. Index `(state, priority, created_at)`.
Trusted publishers get priority offset only — **priority input only
(SLA/sampling), never lowers tier** (§2, `06` §3/§4). SLA timers are
computed, not stored.

### `review_findings`
`id`, `case_id NOT NULL`, `organization_id NOT NULL`, `severity
enum(blocker|major|minor|note)`, `category text` (controlled vocab),
`public_summary text NOT NULL` (plain language), `internal_note text`
(operator-only; never exposed via `/dev/v1`), `created_by text NOT NULL`,
`created_at`. Immutable. Findings are copied into the decision payload shown
to the publisher (public parts only).

### `review_decisions` (immutable)
`id`, `case_id NOT NULL`, `organization_id NOT NULL`, `release_id NOT NULL`,
`outcome enum(approved|changes_requested|rejected|suspended)`, `public_message
text NOT NULL`, `internal_note text`, `decided_by text NOT NULL`,
`decided_at NOT NULL`, `appeal_window_until` (decided_at + **14 days** for
reject/changes_requested; canonical, `05` §14/`06` §7). One decision per case-transition; corrections are
new rows (superseding via `supersedes_id nullable`). Append-only.

### `review_messages`
Publisher↔reviewer thread: `id`, `case_id NOT NULL`, `organization_id NOT
NULL`, `author_kind enum(publisher|reviewer|system)`, `author_id text NOT
NULL`, `body text NOT NULL` (plain text, escaped on render), `internal_note
boolean DEFAULT false` (true = reviewer-only, hidden from publisher API),
timestamps. Immutable: edits are new messages. Index `(case_id, created_at)`.

### `appeals`
`id`, `organization_id NOT NULL`, `case_id NOT NULL`, `decision_id NOT NULL`,
`grounds text NOT NULL`, `state enum(open|under_review|upheld|overturned)`,
`submitted_by uuid NOT NULL`, `submitted_at` (within **decided + 14 days** —
canonical window, `05` §14/`06` §7; not 30d), `decided_at`, `decided_by text`.
**One appeal per decision**; partial unique index on `decision_id` while
state is `open|under_review` (kept). Outcome **overturn → `in_review`**
(canonical `05` T21, same `content_hash`, different reviewer; for a revoked
version, T34 → `revoked_from`). There is **no `changes_requested` appeal
outcome**. Overturn creates a new decision row (never rewrites history).

### `strikes`
Publisher standing (levelled schedule, `06-review-policy.md` §8.1 — replaces
any flat "3 strikes freeze"): `id`, `organization_id NOT NULL`,
`level enum(advisory|level1|level2|level3) NOT NULL`, `reason_code text`
(controlled vocab), `summary text NOT NULL` (public-safe), `internal_note
text`, `issued_by text NOT NULL`, `issued_at`,
`expires_at` (per level below; NULL for non-expiring `level3`), `revoked_at`.
Index `(organization_id, expires_at)`.

| Level | Expiry | Effect |
|---|---|---|
| Advisory | 6 months | Recorded; feeds tier inputs |
| Level 1 | 12 months | **No Tier 1 auto-approve for the next 5 releases** (human review) |
| Level 2 | 12 months | **All releases Tier 3 for 6 months** (restriction lifts only by T&S decision after a clean period) |
| Level 3 (critical) | **Non-expiring** | **Publisher suspension** (revoke affected versions per `05` T31); reinstatement only by T&S lead decision |

Strikes never auto-delete; service-enforced + tested.

### `advisories` (security / policy notices)
`id`, `organization_id NULL` (NULL = platform-wide), `listing_id NULL`,
`release_id NULL`, `severity enum(info|low|medium|high|critical)`, `title text
NOT NULL`, `body_md text NOT NULL` (sanitized), `affected_range text`,
`published_at`, `retired_at`. Immutable content; retirement is the only
mutation. Shown in portal + storefront listing page where linked.

### `incidents`
Platform/publisher incidents affecting consumers: `id`, `organization_id NULL`,
`listing_id NULL`, `kind enum(outage|security|data|policy|other)`, `severity
enum(sev1|sev2|sev3|sev4)`, `title text NOT NULL`, `public_summary text NOT
NULL`, `internal_summary text`, `state enum(open|monitoring|resolved)`,
`started_at`, `resolved_at`. Public summary only via API; internal fields are
operator-only columns (column grants). Links to `status_pages` (§8).

## 5. Build / quality (Studio, evals, private tools)

### `studio_projects` + `studio_snapshots`
`studio_projects`: `id`, `organization_id NOT NULL`, `name text NOT NULL`,
`listing_id NULL FK` (optional link), `kind enum(declarative|code|tool|team)`,
`created_by uuid NOT NULL`, timestamps. Unique `(organization_id, name)`
case-insensitive. `studio_snapshots`: `id`, `project_id NOT NULL`,
`organization_id NOT NULL`, `payload jsonb NOT NULL` (editor graph/definition;
validated like a manifest on save), `summary text`, `created_by uuid NOT NULL`,
`created_at`. Immutable snapshots; a project has many (history list, cursor
paginated). Retention: snapshots deleted with project + 90d grab-bag; draft
release creation copies the chosen snapshot into a release row
(`agent_versions.manifest`).

### `eval_suites`, `eval_cases`, `eval_runs`, `eval_results`
Extends the platform `eval_results` table (`docs/03` §1.4, M10). Portal adds:
`eval_suites` (`id`, `organization_id NOT NULL`, `name`, `version text`,
`methodology text`, `metrics jsonb`, unique `(org, name, version)`);
`eval_cases` (`id`, `suite_id NOT NULL`, `seq int`, `input jsonb` (may contain
publisher fixtures — treat as untrusted, size-bounded), `expected jsonb`,
`tags text[]`, unique `(suite_id, seq)`); `eval_runs` (`id`, `suite_id NOT
NULL`, `organization_id NOT NULL`, `release_id NULL` (what was evaluated),
`state enum(queued|running|done|failed)`, `started_at`, `finished_at`,
`runner_version text`); `eval_results` is the **existing** platform table —
portal runs write rows there (plus `organization_id` nullable column added in
0018 for portal provenance); scores are computed server-side from case
outcomes, never client-supplied aggregates. Retention: results retained;
case inputs purged per suite retention (default 90d).

### `private_tools`
Publisher-private tools usable only by their own listings:
`id`, `organization_id NOT NULL`, `slug text NOT NULL`, `name text NOT NULL`,
`kind enum(http|local|mcp)`, `definition jsonb NOT NULL` (validated; endpoint
URLs https-only, no credentials; SSRF rules in threat model apply before any
invocation path exists), `state enum(draft|active|disabled)`, timestamps.
Unique `(organization_id, slug)`. Private tools are **never** storefront-
listed; referencing one from a public release requires it to be promoted to
a platform `tools` row via review (separate admin action, audited).

### `fixtures`
Test fixtures for studio/evals: `id`, `organization_id NOT NULL`, `project_id
NULL FK`, `name text NOT NULL`, `storage_key text NOT NULL`, `sha256 text NOT
NULL`, `size_bytes bigint NOT NULL` (≤10 MiB per fixture in v1),
`content_type text NOT NULL`, `uploaded_by uuid NOT NULL`, timestamps.
Unique `(organization_id, project_id, name)`. Scanned on upload (same worker
as artifacts); treated as untrusted content everywhere.

## 6. Money (publisher side)

Detail and posting rules: `08-finance.md` (finance doc) — this section is the
schema contract only. All amounts `bigint` minor units; every mutation is a
balanced double-entry transaction in the existing ledger (see §7); every
mutation carries an idempotency key (existing partial-unique index in
`0016_ledger_idem_account.sql`).

### `pricing_plans` (DERIVED CACHE of the live release's manifest pricing)
**Derived cache, not an independent source of truth.** Manifest pricing in
the release (`agent_versions.manifest`) is the **sole source**; this table
is materialized from the live snapshot at LIVE (§3/§4) and swapped atomically
with it. There is no listing-level default path.
`id`, `listing_id NOT NULL`, `organization_id NOT NULL`, `model
enum(free|per_run|subscription|usage)` (matches manifest pricing enum in
`packages/contracts`), `amount_minor bigint NOT NULL DEFAULT 0`, `currency
char(3) NOT NULL`, `trial_run_count int DEFAULT 0` (0–10, cf. manifest spec),
`max_cost_per_run_minor bigint NULL`, `state enum(active|retired)`,
`effective_from timestamptz NOT NULL` (= live snapshot `published_at`),
`source_release_id NOT NULL FK→agent_versions` (the live release this cache
row was derived from; NOT NULL always), `version int`. Unique **active** row
per listing, derived from the live snapshot (partial unique
`WHERE state='active'`). A price change is a new release version (strictly
greater semver, §4) — the cache updates only when that release goes LIVE.
Price changes never rewrite history — see `price_changes`. Existing
platform `plans` (consumer subscription tiers) are a different concept and
unchanged.

### `price_changes` (append-only)
`id`, `pricing_plan_id NOT NULL`, `organization_id NOT NULL`, `old_amount_minor
bigint NULL`, `new_amount_minor bigint NULL`, `old_currency char(3) NULL`,
`new_currency char(3) NULL`, `reason text`, `changed_by uuid NOT NULL`,
`changed_at NOT NULL`, `effective_at NOT NULL`. Immutable. **Price-change
notice (canonical, `08-finance.md` §10.2):** decreases effective immediately
for new charges; **increases require `effective_at >= changed_at + 7 DAYS`
minimum notice** (enforced in service) and apply to subscribers only at
their **next renewal** — never mid-period, never retroactively (I5, §7).
(30-day rule deleted.)

### `offers` — **DEFERRED in v1**
**DEFERRED v1 pending the `08-finance.md` posting template (discount funding
is undefined: who bears a %-off discount — publisher, platform, or split —
has no posting template yet).** The tables below are planned schema only and
are **not in the v1 money path**: no offer/promo posting may ship until an
`08` template defines discount funding and adds it to the governed account
registry (§7).
Time-boxed discounts: `id`, `listing_id NOT NULL`, `organization_id NOT NULL`,
`kind enum(percent_off|fixed_off|free_trial_extension)`, `value_bps int NULL` /
`amount_minor bigint NULL` (exactly one set per kind — CHECK),
`starts_at NOT NULL`, `ends_at NOT NULL` (CHECK `ends_at > starts_at`, max 90d),
`max_redemptions int NULL`, `state enum(draft|active|expired|cancelled)`,
`created_by uuid NOT NULL`. Unique partial: one active offer per listing per
kind. Offer stacking: none in v1 (planned: single active offer wins).
**Precedence is undefined/deferred** (no finance-doc precedence exists until
the deferred posting template lands) — this section makes no precedence claim
beyond "none in v1, not in the v1 money path".

### `promo_codes`
`id`, `organization_id NOT NULL`, `listing_id NULL` (NULL = org-wide),
`code_hash bytea UNIQUE NOT NULL` (only hash stored), `kind` as offers,
`amount_minor bigint NULL`, `max_redemptions int NOT NULL DEFAULT 1`,
`redemption_count int NOT NULL DEFAULT 0`, `expires_at`, `state
enum(active|disabled|exhausted|expired)`. Index `(organization_id)`.
**Deferred in v1 with `offers`** (not in the v1 money path; see above).
Redemption (when un-deferred) is a single atomic `UPDATE ... WHERE redemption_count <
max_redemptions` + ledger posting in one transaction.

### `earnings` (query-time projection of ledger legs)
`id`, `organization_id NOT NULL`, `listing_id NOT NULL`, `release_id NULL`,
`workspace_id NULL` (consumer workspace that generated it; NULL for passive
items), `amount_minor bigint NOT NULL`, `currency char(3) NOT NULL`, `kind
enum(sale|run_capture|subscription|usage|refund_reversal|chargeback|
adjustment)` (kind names aligned to `08-finance.md` §4 flows: `sale`/
`subscription` = plan purchase §4.2, `run_capture` = per-run capture
§4.3–§4.4, `refund_reversal` = §4.6, `chargeback` = §4.7, `adjustment` =
true-ups/next-statement corrections §6.4),
`ledger_tx_id text NOT NULL` (link to balanced transaction), `statement_id
NULL FK→statements`, `occurred_at NOT NULL`, `idempotency_key text UNIQUE`.
Append-only (reversals are new rows with `kind=refund_reversal|chargeback|
adjustment`).
Index `(organization_id, occurred_at)`, `(listing_id)`. **Earnings are a
query-time projection of ledger legs — the ledger is the truth**, not a
nightly-rebuilt table as source of truth. A materialized view/cache may
exist for read performance, but it is derived, continuously reconciled
against the ledger (§7), and never hand-edited; if it disagrees with the
ledger, the ledger wins.

### `statements` + `statement_lines` (immutable once issued)
`statements`: `id`, `organization_id NOT NULL`, `period_start date NOT NULL`,
`period_end date NOT NULL`, `currency char(3) NOT NULL`, `gross_minor bigint
NOT NULL`, `fees_minor bigint NOT NULL`, `refunds_minor bigint NOT NULL`,
`reserve_delta_minor bigint NOT NULL`, `net_payable_minor bigint NOT NULL`,
`state enum(draft|issued|paid|void)`, `issued_at`, `paid_at`, `content_hash
text` (SHA-256 over issued lines — tamper-evident), timestamps. Unique
`(organization_id, period_start, period_end, currency)`. Once `issued`:
content frozen (trigger); fixes are a new adjustment statement next period.
`statement_lines`: `id`, `statement_id NOT NULL`, `organization_id NOT NULL`,
`earning_id NULL FK`, `label text NOT NULL`, `amount_minor bigint NOT NULL`,
`currency char(3) NOT NULL`, `occurred_at NOT NULL`. Both INSERT-only after
issue (app role grants enforced per state via trigger). Retention: financial
rows retained indefinitely (anonymized on org closure).

### `payouts`
`id`, `organization_id NOT NULL`, `statement_id NULL FK` (NULL = manual/
advance), `payout_account_id FK→payout_accounts NOT NULL`, `amount_minor bigint
NOT NULL`, `currency char(3) NOT NULL`, `state enum(requested|processing|
paid|failed|returned|cancelled)`, `provider_ref text` (opaque),
`idempotency_key text UNIQUE NOT NULL`, `requested_at`, `paid_at`, `failure_code
text` (safe code only), `fee_minor bigint NOT NULL DEFAULT 0`. Payout requires
`tax_profiles.form_state='accepted'` and balance ≥ threshold (service rule;
threshold in finance doc). Index `(organization_id, requested_at)`.

### `disputes` + `refund_actions`
`disputes`: `id`, `organization_id NOT NULL` (affected publisher), `listing_id
NULL`, `amount_minor bigint NOT NULL`, `currency char(3) NOT NULL`, `reason
enum(chargeback|fraud_claim|quality|billing_error|other)`, `state
enum(open|evidence_needed|under_review|won|lost|accepted)`, `provider_ref
text`, `evidence text` (publisher-supplied, plain text), timestamps,
`idempotency_key text UNIQUE NULL` (provider webhook dedupe). `refund_actions`:
`id`, `dispute_id NULL FK`, `organization_id NOT NULL`, `earning_id NULL FK`,
`amount_minor bigint NOT NULL`, `currency char(3) NOT NULL`, `kind
enum(full|partial|goodwill)`, `state enum(requested|approved|posted|rejected)`,
`requested_by uuid NOT NULL`, `approved_by text`, `ledger_tx_id text`,
`idempotency_key text UNIQUE NOT NULL`, timestamps. Refunds always post as
new ledger transactions (earning reversal + consumer credit); never updates.

### `reserves`
Publisher reserve holds: `id`, `organization_id NOT NULL`, `amount_minor bigint
NOT NULL`, `currency char(3) NOT NULL`, `reason enum(new_publisher_hold|
dispute_hold|risk_hold|release)`, `state enum(active|released|expired)`,
`statement_id NULL FK`, `released_at`, `expires_at` (default +90d),
`ledger_tx_id text NOT NULL`. Index `(organization_id, state, expires_at)`.
Reserve is ledger-backed (account `publisher_reserve:<orgId>`, §7); expiry
releases via scheduled job posting a balanced transaction.

### `publisher_ledger_accounts`
Account registry (projection over ledger account strings — see §7; canonical
names per `08-finance.md` §3 / ADR-0009):
`id`, `organization_id NULL` (NULL = platform account), `account_key text
NOT NULL` (governed keys only: `platform_fee_revenue`,
`publisher_payable:<orgId>`, `publisher_reserve:<orgId>`,
`cogs_pass_through`, `trial_subsidy:<orgId>`, `devtest_allowance:<orgId>`,
`statement_payable:<orgId>:<period>`, `consumer_funds:<workspaceId>` —
including `consumer_funds`, which **is** listed here), `kind
enum(platform_fee_revenue|publisher_payable|publisher_reserve|
cogs_pass_through|trial_subsidy|devtest_allowance|statement_payable|
consumer_funds)`, `currency char(3) NOT NULL`, `state enum(active|closed)`.
**Unique `(account_key, currency)`** (no other account strings may be
posted). Deleted variants: `reserve:<org>`, `pass_through_cogs`,
bare/platform `trial_subsidy`, `dev_test`, `platform_revenue`. Existing
ledger rows already carry `account text` (`credits|revenue|clearing` map
into posting templates unchanged in effect, ADR-0009); this table gives the
governed strings a registry for portal kinds. No balances stored here
(derived from `ledger_entries` by aggregation; reconciled continuously, §7).

## 7. Money accounts and posting rules (summary)

**Stored-sign rule pinned by ADR-0009 (debit-positive):** debit legs store
`+amount`, credit legs store `−amount`; every account declares a normal
balance and posting templates declare (debit account, credit account, amount
expression). This pointer is the extent of the claim here — posting templates
are **not** asserted settled beyond that rule (ADR-0009 freeze: no new money
migrations/payout code until templates + property tests exist).

Account registry (canonical, `08-finance.md` §3 / ADR-0009; **unique
`(account_key, currency)`**; no other account strings may be posted):

| Account key | Scope | Meaning |
|---|---|---|
| `platform_fee_revenue` | platform | Platform fee/share recognized as revenue. |
| `publisher_payable:<orgId>` | per org | Amount owed to a publisher (statement/payout lifecycle). |
| `publisher_reserve:<orgId>` | per org | Held rolling reserve (§6 `reserves`). |
| `cogs_pass_through` | platform | Model/tool costs passed through at cost (no markup unless priced in). |
| `trial_subsidy:<orgId>` | per org (publisher-owned) | Cost of free trial runs (`trial_run_count`), **publisher-funded with per-version caps** (`08` §4.5). |
| `devtest_allowance:<orgId>` | per org | Platform-funded `developer_test` allowance (`08` §4.11); metered separately, excluded from revenue, earnings and payouts. |
| `statement_payable:<orgId>:<period>` | per org × period | Locked statement obligation after monthly close (`08` §4.8). |
| `consumer_funds:<workspaceId>` | per workspace | Credits consumers prepaid (existing wallet behavior; unchanged). |

Posting rules (full version in finance doc; enforced in service + DB):

1. Every money mutation = one balanced transaction (Σ entries = 0 per
   `txId` per currency), idempotency key required; corrections are new
   `adjust` transactions referencing the original `ledger_tx_id`, never edits.
   **Verified 2026-12-09: there is NO existing sum-zero deferred constraint
   and NO append-only triggers in `apps/api/drizzle/*.sql`** — balance today
   is code-enforced pairing in the posting helper plus the reconcile check
   (`08` §7.1: per-`txId` Σ=0, global zero, payable identity). Portal
   append-only grants/triggers, if added, are a 0019 deliverable, not an
   existing invariant. **Known exception today:** account/workspace deletion
   currently **deletes ledger rows** (`workspace/service.ts` deletes
   `ledgerEntries` by workspace) — portal/org money rows must not inherit
   that path (org closure anonymizes/retains per §6).
2. Sale/usage flow: debit `consumer_funds:<workspaceId>` → credit
   `cogs_pass_through` (actual COGS, pass-through only) +
   `platform_fee_revenue` (platform cut) + `publisher_reserve:<orgId>`
   (held share) + `publisher_payable:<orgId>` (publisher share, remainder).
   Splits computed server-side from the live snapshot's manifest pricing
   (via the derived `pricing_plans` cache) at `occurred_at`; never from
   client input. Trial runs charge the consumer 0 and accrue to
   `trial_subsidy:<orgId>` (publisher-funded, per-version caps; cap
   exhausted ⇒ trial stops, consumer never silently charged).
3. Refund: reverse proportionately to the original posting with a new
   transaction referencing the original `ledger_tx_id` (`08` §4.6).
   Chargeback: claw `publisher_reserve:<orgId>` first, then
   `publisher_payable:<orgId>` (may go negative, ADR-0009/`08` §4.7).
4. Payout: debit `statement_payable:<orgId>:<period>`, credit the provider
   clearing leg; `devtest_allowance` postings never reach payout.
5. Amounts are integer minor units end-to-end (DB `bigint`, API JSON numbers
   checked ≤ 2^53−1, money math in `bigint` — no floats anywhere).

## 8. Engagement

### `review_responses`
Publisher replies to consumer reviews: `id`, `organization_id NOT NULL`,
`listing_id NOT NULL`, `review_id FK→reviews NOT NULL` (existing consumer
table), `body text NOT NULL` (plain text ≤2000 chars, escaped on render),
`author_id uuid NOT NULL`, `state enum(published|hidden|removed)`,
timestamps. Unique `(review_id)` (one response per review; edits create a new
row and hide the old — `state` transition audited). Consumer `reviews` table
unchanged; responses never alter stars/aggregates (computed server-side).

### `support_threads` + `support_messages`
`support_threads`: `id`, `organization_id NOT NULL`, `listing_id NULL`,
`subject text NOT NULL`, `state enum(open|waiting_publisher|waiting_consumer|
resolved|closed)`, `opened_by_kind enum(consumer|publisher|system)`,
`opened_by_id text NOT NULL`, `assignee_id uuid NULL`, timestamps.
`support_messages`: `id`, `thread_id NOT NULL`, `organization_id NOT NULL`,
`author_kind enum(consumer|publisher|reviewer|system)`, `author_id text NOT
NULL`, `body text NOT NULL` (plain text, ≤10k chars), `internal_note boolean
DEFAULT false`, `created_at`. Immutable messages. Index `(thread_id,
created_at)`, `(organization_id, state)`. Attachments: none in v1 (links must
be `support_url`-family https; arbitrary URLs rejected).

### `shared_runs`
Publisher-visible run transcripts shared by a consumer (opt-in): `id`,
`organization_id NOT NULL` (receiving publisher), `listing_id NOT NULL`,
`source_run_id uuid NOT NULL` (consumer `runs`), `shared_by_workspace_id uuid
NOT NULL`, `redaction_level enum(summary|full) DEFAULT summary`,
`state enum(active|revoked|expired)`, `expires_at` (default +30d), `created_at`.
Consent recorded at share time (`consent_at NOT NULL`); revoke is immediate
and audited. Payloads are **never** copied into publisher tables — reads join
to the consumer run through a redaction view (summary: state/cost/duration/
tools; full: + redacted step text per existing redaction pipeline).
Retention: rows deleted at expiry; audit retains the share/revoke events.

### `status_pages`
Public publisher status: `id`, `organization_id UNIQUE NOT NULL`, `slug text
UNIQUE NOT NULL`, `title text NOT NULL`, `description text`, `state
enum(active|disabled)`, timestamps. Component/incident bodies live in
`incidents` (§4); status page aggregates them. No uptime SLA claims in v1
(computed from probe data only when that pipeline exists).

### `notifications` (portal extension of existing table)
Existing consumer `notifications` table stays. Portal notifications use the
same table with `organization_id` nullable column (0018) and `audience
enum(consumer|publisher)` — publisher rows set `organization_id`, consumer
rows keep `workspace_id`. Dedupe via the portal outbox `event_id` unique-where-set (added in 0018; no dedupe column exists today — verified 2026-12-09).
Retention 90d (existing rule).

### `webhook_endpoints` + `webhook_deliveries`
`webhook_endpoints`: `id`, `organization_id NOT NULL`, `url text NOT NULL`
(https only, no embedded credentials, no private/loopback ranges — SSRF
guard at create + at delivery), `events text[] NOT NULL` (allow-listed event
names), `secret_encrypted bytea NOT NULL` (signing secret, envelope-encrypted;
shown once at creation, then only last-4 fingerprint), `state
enum(active|disabled)`, `created_by uuid NOT NULL`, timestamps.
`webhook_deliveries`: `id`, `endpoint_id NOT NULL`, `organization_id NOT NULL`, `event_type text NOT NULL`, `event_id text NOT NULL`
(stable idempotency id for receivers), `payload jsonb NOT NULL` (signed
envelope `{id, type, created, data}`), `state enum(pending|delivered|failed|
dead)`, `attempts int DEFAULT 0`, `next_attempt_at`, `last_status_code int`,
`last_error text` (safe summary, no response bodies), timestamps. Unique
`(endpoint_id, event_id)`. Delivery: HMAC-SHA256 signature header
(`AgentStore-Signature: t=…,v1=…`), exponential backoff (1m→…→24h, then
`dead`), receiver-side dedupe on `event_id`. Retention: deliveries 90d.

### `analytics_rollups`
Pre-aggregated metrics: `id`, `organization_id NOT NULL`, `listing_id NULL`,
`metric enum(installs_completed|net_active_installs|uninstalls|uninstall_rate|
active_workspaces_dau|active_workspaces_wau|active_workspaces_mau|
active_workspace_ratio|runs_started|runs_completed|runs_failed|success_rate|
stopped_rate|expired_rate|cost_per_run_mean|cost_per_run_median|latency_p50|
latency_p95|approval_requests|approval_approve_rate|approval_deny_rate|
approval_expiry_rate|approval_median_decision_time|headline_rating|
verified_review_share|trust_score|search_impressions|top_search_terms|
search_ctr|cohort_retention|cohort_active_7d_30d|impressions|funnel_views|
gross_consumer_spend|platform_fees|pass_through_cogs|publisher_gross_earnings|
refunds|reserve_movements|trial_subsidy_cost|net_earnings|tool_usage|
tool_error_rate|token_use|denial_by_action|median_approval_wait|
developer_test_runs|eval_pass_trend|trial_to_add_conversion|add_flow_drop_off|
impression_to_add) NOT NULL`
(canonical metric IDs from the `07-metrics.md` dictionary §5–§8 — including
**approvals** (`approval_*`), **impressions** (`search_impressions`/
`impressions`), **uninstalls**, and **denials** (`denial_by_action`); the old
`installs|runs|trials|revenue|refunds|reviews|support_threads` enum is
deleted), `grain enum(hour|day|week|month) NOT NULL`, `bucket_start
timestamptz NOT NULL`, `value_minor bigint NULL` / `value_count bigint NULL`
(exactly one — CHECK), `currency char(3) NULL`, `sample_size int NOT NULL`,
`distinct_workspaces int NULL`, `suppressed boolean NOT NULL DEFAULT false`.
Unique `(organization_id, listing_id, metric, grain, bucket_start)`.
**Suppression (I6, canonical):** cells with **<10 distinct workspaces** are
stored **suppressed** (`suppressed=true`, values withheld) and are **never
returned with a value OR `sample_size`** — the API returns only
`suppressed: true` (no value, no sample size, no "<10" number). Unsuppressed
distinct-workspace counts are **rounded to the nearest 5** before return
(rates computed from unrounded internals, `07` §10.4). Money metrics
(`gross_consumer_spend` … `net_earnings`) are computed from the ledger at
query time (`07` §8.2/§9.1) — any stored rollup for them is a cache the
ledger overrides on disagreement.
Rollups are computed by scheduled jobs from source rows — never written by
publisher requests. (Existing search/index aggregates unaffected.)

### `alert_rules`
`id`, `organization_id NOT NULL`, `metric text NOT NULL` (allow-list =
canonical `analytics_rollups.metric` IDs above),
`condition enum(gt|gte|lt|lte) NOT NULL`, `threshold_minor bigint NULL` /
`threshold_count bigint NULL`, `window enum(1h|24h|7d) NOT NULL`,
`channel enum(email|webhook) NOT NULL`, `webhook_endpoint_id NULL FK`,
`state enum(active|paused)`, `last_triggered_at`, timestamps. Unique
`(organization_id, metric, channel, window)`. Evaluation is server-side job;
triggering posts a notification + optional webhook delivery (deduped per
`(rule, hour)`).

### `audit_events` extension (existing table, hash-chained)
Add in 0018/0020: `organization_id uuid NULL FK` (NULL = platform/consumer
event as today), `actor_kind enum(user|api_token|system|operator)`, `request_id
text`, `result enum(success|denied|error)` (existing `result text` retained).
Existing columns (`actor`, `action`, `target`, `input_summary`, `prev_hash`,
`hash`) unchanged; one global chain (per `docs/03` §1.4) — org events join the
same chain, guaranteeing cross-tenant tamper evidence. Rules: `input_summary`
carries **safe summaries only** (ids, enums, counts — never bodies, secrets,
tokens, tax ids, payout destinations); app role has INSERT+SELECT only;
every portal mutation writes an event in the same DB transaction as the
change (audit-before-commit). Retention: retained; subject anonymized on
deletion (existing rule).

## 9. Invariants (§7.2 as enforceable rules)

| # | Invariant | Enforcement |
|---|---|---|
| I1 | **Namespace gate.** A listing's namespace is either a platform namespace (`org:<slug>`, no verification needed) or a domain with a `verified` `domain_verifications` row for that org. On org closure/abandonment the namespace is tombstoned for 12 months (`namespaces.tombstone_until`), then claimable again only with fresh verification. | Service check at listing create/rename + DB partial-unique on live verified domains; nightly domain re-check job flips stale verifications to `failed`. Tests: unverified domain ⇒ 422; tombstoned ⇒ 422 until `tombstone_until`. |
| I2 | **Semver monotonic + editability.** New content requires a strictly greater semver; same semver + different hash after a final state = conflict. Content editable only in `draft`/`changes_requested` (`changes_requested` same-version resubmit, hash changed or re-affirmed, `05` T19); **immutable once submitted**. `rejected`/`withdrawn`-final/`superseded`/`rolled_back`/`revoked`/`removed` are terminal for that version (sole exits: T21/T34 appeal). | `semver_sortkey` generated column + unique `(listing_id, semver)` on the `agent_versions` row (no parallel releases table) + trigger rejecting a strictly-greater violation on insert; same-row hash changes allowed only in `draft`/`changes_requested`. |
| I3 | **One live release per channel.** Per listing, at most one `live` release is storefront-live per channel; preview channels are separate. Snapshot is created at **LIVE** (100% rollout / scheduled-immediate), NOT at approval. Superseding is atomic at T25: successor `live` + predecessor `superseded` + snapshot swap in one transaction. | Partial unique index on `agent_versions(listing_id) WHERE state='live' AND channel='stable'` (channel stored on version row; preview carries `channel='preview:<id>'`); `published_snapshots` live-row unique per `(listing, locale)`. **Rollback = snapshot pointer revert to the previous live release + `superseded → live` reactivation (guarded, audited, T28)**; rolled-back version → `rolled_back` terminal. NOT a new-higher-semver re-approval. |
| I4 | **Snapshot-only storefront reads.** Storefront/search/stats read `published_snapshots` (live rows) only — never `listing_drafts`, never non-live releases, never manifest blobs directly. Suspended/revoked/removed releases produce no live snapshot (retired in the same transaction). | Repository-layer rule + integration tests (draft/suspended/in-review content invisible publicly); snapshot inserted only in the LIVE transaction (T25, 100% rollout or scheduled-immediate go-live); consumer read paths migrated incrementally, contract tests prevent regression. |
| I5 | **Money.** Integer minor units; balanced postings; idempotency keys on every mutation (existing partial-unique); statements immutable once issued; **price increases need ≥7 days' notice, effective for subscribers at next renewal** (decreases immediate for new charges; never retroactive); trials **publisher-funded with per-version caps**; `devtest_allowance` never reaches payouts; stored signs debit-positive per **ADR-0009**. | **Verified: NO existing sum-zero deferred constraint and NO append-only triggers exist** (`apps/api/drizzle/*.sql` scan, 2026-12-09) — balance is code-enforced pairing plus the reconcile check (Σ per `txId`=0, global zero, payable identity; alert/block on drift). Known exception: account deletion currently deletes ledger rows — portal money must not inherit that path. DB: `(org, period, currency)` unique, statement content-hash. Service: ADR-0009 posting templates only (no free-form account strings from clients), governed registry unique `(account_key, currency)`. |
| I6 | **Privacy k≥10.** Cells with **<10 distinct workspaces** are stored suppressed and **never returned with a value OR `sample_size`** (`suppressed: true` only); unsuppressed distinct counts rounded to nearest 5. Counts server-computed. | Query-layer filter on every analytics/stats read (no code path returns raw small-cell values or sample sizes); rollup rows stored `suppressed=true` with values withheld; property/adversarial tests fuzz small-cell and differencing queries (`07` §10.5). Email/PII columns are hash-only where noted (`listing_waitlists`, `preview_testers`, audit `input_summary`). |
| I7 | **Audit everything, redact first.** Every portal mutation writes a hash-chained `audit_events` row in the same transaction; `input_summary` is redacted by allow-list builders (no bodies/secrets/PII); denied attempts (authz failures) are also audited with `result=denied`. | Single `audit()` helper used by all mutating services (no direct inserts); lint/test forbids raw-body summaries; chain verification job (`audit verify`) in CI + nightly. Secrets (tax ids, payout destinations, token hashes beyond fingerprint, webhook secrets) are structurally absent from summaries — tested with canary values. |
| I8 | **Immutability.** Releases are content-immutable **once submitted** (`draft`/`changes_requested` editable only; `changes_requested` edits = new hash via T19 resubmit on the same version). Issued statements, accepted agreements, verification records, review decisions, audit events: INSERT-only (corrections = new superseding rows). | Single state-machine module is authoritative (`05` §17); DB trigger backstop on content columns + role grants (`REVOKE UPDATE/DELETE`) are portal-migration deliverables (none exist today, §7); the only allowed UPDATEs are state-machine columns and `published_snapshots.superseded_at` via dedicated function. |

## 10. Open decisions affecting this model

Tracked in `04-dev-api.md` (Q1–Q5): RLS state audit, Listing↔existing-tables
shape for tools/teams (**Q2 decided in §3 above**: unified Listing identity,
`organization_id` only on the wrapper), tax/payout provider + KMS choice, consumer-vs-publisher
`api_tokens` split, and whether `preview_channels` ship in the first portal
milestone. None block writing migrations 0017–0018 schemas; all block
*applying* money/identity migrations until decided.

---

*Related: `docs/03-data-model.md` (platform model), `docs/04-api.md` (consumer API conventions — `/dev/v1` follows the same envelope/idempotency rules with the deltas in `04-dev-api.md`), `docs/05-agent-package-spec.md` (manifest — single source of truth), `docs/portal/04-dev-api.md`, `docs/portal/openapi-dev-v1.yaml`. Money posting detail lives in the finance doc (`08-finance.md`, portal series).*
