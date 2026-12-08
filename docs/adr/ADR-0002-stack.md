# ADR-0002: Default stack (TypeScript pnpm monorepo)

- **Status:** accepted
- **Date:** 2026-12-08
- **Owner:** project owner (brief grants stack ownership; deviations recorded here)
- **Related:** build brief §4; `docs/02-architecture.md`; legacy ADR-001 (applies to the legacy repo only, not this one)

## Context

The brief supplies a default stack "override with an ADR". Constraints on this machine: Windows 11 + WSL2, 2-core CPU, 16 GB RAM, **13.3 GB free disk**, **no Docker** (user decision), pnpm 10.20 / Node 22 available. Every dependency must be justified; disk and ops simplicity matter.

## Options considered

1. **Chosen: Next.js (App Router) + Fastify + Drizzle + Zod + pg-boss**
   - Next.js SSR for catalog/story discovery pages (deep-linkable, fast first paint, SEO-shaped content), React islands for sheets/console.
   - Fastify over NestJS: small, fast, first-class Zod integration via `fastify-type-provider-zod` → OpenAPI generated from the same schemas (single source of truth).
   - Drizzle over Prisma: SQL-first (RLS, pgvector, partial indexes stay visible), no engine binary downloads (disk), migrations as plain SQL we control.
   - **pg-boss** (Postgres-backed durable jobs) over BullMQ/Temporal: BullMQ requires Redis (extra service, no Docker), Temporal requires a server + heavy ops. pg-boss gives at-least-once + transactional outbox **inside the database we already run** — zero new infra (pg-boss's transactional-outbox behavior: **to verify at M0**).
2. NestJS + Prisma + BullMQ — more framework magic, larger install, Prisma engines, needs Redis. Rejected on disk + simplicity.
3. Vite SPA + Fastify — lighter, but no SSR for discovery/story pages; richer deep-link/sharing story with SSR. Rejected.
4. Temporal — best durability semantics, but a server process we cannot justify without Docker. Rejected for now; revisit if job complexity outgrows pg-boss (recorded trigger: >3 workflow types with long-running human wait states beyond approvals).

Supporting choices (brief defaults, accepted): Zod everywhere; Vitest (unit/contract), Playwright (e2e), fast-check (property), Stryker (mutation), k6 (load, standalone binary); ESLint + Prettier; pino structured logs + OpenTelemetry SDK (stdout/file exporter in dev); GitHub Actions workflow file (activation pending owner approval to create a remote repo — see ADR-0003).

## Decision

Adopt option 1 as the repo-wide stack. The legacy repo's zero-dependency rule does **not** apply here; the brief pre-authorizes this default set. Any dependency outside this list requires justification + owner approval (recorded in DECISIONS.md and the milestone report).

## Consequences

- Positive: one database serves system-of-record + queue + vector search; generation pipeline Zod → OpenAPI → typed client; no Redis/Temporal/MinIO required for M0–M8.
- Negative: pg-boss ties job throughput to Postgres (acceptable at this scale; measured, not assumed); single-node in-process rate limiting until a shared store is needed (trigger: multi-node deployment decision).
- Reversibility: medium — swapping Fastify/NestJS or Drizzle/Prisma later is localized behind `packages/db` + route registrations; queue swap is contained in `packages/jobs`.
- Follow-up: record exact pinned versions in the lockfile at M0; license inventory in evidence.
