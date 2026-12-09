# ADR-0010: Organization tenancy as a layered migration (orgs beside workspaces)

- **Status:** accepted
- **Date:** 2026-12-09
- **Owner:** project owner (delegated)
- **Related:** `docs/portal/02-architecture.md` §8.1, `03-data-model.md` §2/§9, `09-threat-model.md` §5.15; hostile reviews H1/H2 (2026-12-09)

## Context

The platform is tenanted by consumer `workspaces` with server-side authorization checks — verified 2026-12-09: **no PostgreSQL RLS policies exist** in migrations 0000–0016 (the upstream `docs/03-data-model.md` §2 claim of RLS is false and has been corrected). The portal needs organizations as a publisher tenant type. Drafts disagreed on the migration shape: backfill `workspaces.organization_id` 1:1 (02) vs leave pre-existing rows NULL = platform-operated (03), put `organization_id` on every catalog table vs only on the listings wrapper, and whether workspace checks may ever satisfy org checks (09 says never).

## Decision

1. **Organizations are a new tenant layer beside workspaces**, not a rename: workspaces remain the consumer tenant; organizations own publisher objects (listings, releases via versions, finance). No dual-read fallback — an org authorization check is never satisfied by a workspace check (09 invariant retained).
2. **Staged additive migration (0017+), each step reversible:** (a) create org tables + nullable `organization_id` on the listings wrapper only (agents/tools/teams are kind payloads behind Listing and carry no org column); (b) backfill: each existing personal workspace gets a linked 1:1 organization for consumer linkage; pre-existing operator/seed publisher rows keep `organization_id IS NULL` meaning platform-operated until an Owner claims them in D1 — no ownership is inferred; (c) enable RLS for **both** workspace-scoped and org-scoped tables in one tested pass (policies are new, not pre-existing); (d) NOT NULL only after dual-run verification in tests.
3. **Cross-organization tests are the exit gate:** every `/dev/v1` endpoint gets cross-org read/write denial tests before its milestone closes (brief §7.2).
4. **Reviewer identity is separate from day one of the Review Console (D6):** SSO + hardware-key enrolment is a D6 entry gate; shipping publish rights on the consumer `admin` role flag and retrofitting later is explicitly rejected.

## Consequences

- Positive: existing consumer isolation behavior is untouched during migration; platform-operated seed/demo data never silently becomes publisher-owned; RLS lands once, tested, for both tenancies.
- Negative: two tenancy concepts must be reasoned about until consumer workspaces optionally link to orgs; listing-wrapper indirection adds a join to some catalog reads.
- Reversibility: high until step (d); NOT NULL + RLS enforcement is the one-way step, gated on the cross-org test suite passing.
- Trigger to revisit: if consumer workspaces are ever merged into organizations (would supersede this ADR with a data-migration plan).
