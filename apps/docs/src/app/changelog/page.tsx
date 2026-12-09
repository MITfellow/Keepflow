import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Changelog",
  description: "AgentStore changelog: what shipped, milestone by milestone.",
};

const ENTRIES = [
  {
    date: "2026-12-09",
    title: "M12 workspace completeness + privacy",
    body: "Audit log reads and JSON export per workspace; per-member notifications (approval requested/decided are delivered to all members); workspace settings (owner/admin, audited); full data export bundle; run-history deletion; and account deletion requiring explicit confirmation — all FK-ordered and tested end-to-end, including that a deleted account can no longer sign in. Offline banner journey added to e2e; en-only localization completeness is now a unit test (owner decision D-F6).",
  },
  {
    date: "2026-12-09",
    title: "M11 teams (DAG runtime)",
    body: "Team definitions are validated DAGs — cycles, self-loops, fan-out >3, depth >5, unknown members, and negative budgets are impossible to store (property-tested). Installing a team pins every member and returns one combined permission review. Execution runs nodes in topo order with per-node traces and a shared budget that stops overruns; an approval pause inside a node pauses the team and resumes cleanly. Three first-party teams seeded: Morning Brief, Money Check, Trip Studio.",
  },
  {
    date: "2026-12-09",
    title: "M10 reviews, evals, trust score",
    body: "Reviews with verified-run badges computed from logged completions (one per user, upsert), helpful-vote toggles, and four sort orders. Run-derived success stats are computed server-side with sample size and timestamp — never invented. Trust score (0–100) blends success/rating/eval/confidence and honestly returns null 'Not enough runs yet' under 10 samples. Eval harness runs reproducible dry-run suites stored with sample sizes; runs are admin-gated.",
  },
  {
    date: "2026-12-09",
    title: "M9 add/hire lifecycle + reference agents 7–10",
    body: "Installations pin exact published versions and freeze manifest permissions as grants; updates compute new scopes server-side and require re-approval before applying; removal revokes grants while preserving run history. Trials are dry-run recordings with server-side counted limits (bypass-proof). Schedules (once/cron UTC, validated) execute due work via run-due. Catalog now has 10 first-party reference agents. Code-kind sandbox execution remains deferred to the worker (no arbitrary code runs anywhere yet).",
  },
  {
    date: "2026-12-09",
    title: "M8 billing",
    body: "Double-entry ledger (credits/revenue/clearing, every transaction balanced, property-tested), credit holds with capture/release, plans (free/plus/pro/team), invoices, test-mode payment provider with HMAC webhooks — replays deduped by event id, out-of-order renewals deferred safely — single-use redemption codes, and a reconciliation report that flags tampered entries. All amounts integer minor units. Also fixed app-wide: Fastify validation errors now always emit the standard error envelope instead of failing serialization.",
  },
  {
    date: "2026-12-09",
    title: "M7 model gateway + runtime",
    body: "Run lifecycle (queued→starting→running⇄waiting_approval→terminal) with append-only contract-typed events and SSE replay. Model provider abstraction: deterministic fake when no key is configured (reported as such), real OpenAI-compatible HTTP adapter when MODEL_API_KEY/MODEL_BASE_URL are set. Reference agents 1/2/5 run end-to-end: tool steps are kernel-policy-gated, high-risk steps pause for approval and resume after decision, denial fails safely, provider chaos fails cleanly. Stop is immediate and measured.",
  },
  {
    date: "2026-12-09",
    title: "M6 tool gateway + vault",
    body: "12 first-party tools registered; workspace connections store credentials only as AES-256-GCM vault envelopes (DB-dump test proves zero plaintext, rotation re-wraps keys). Every execute is kernel-policy-checked, SSRF-egress-guarded (https-only, private/metadata addresses blocked), secret-redacted, and audited. Stand-in provider executes deterministically until real providers land per-tool in M9.",
  },
  {
    date: "2026-12-09",
    title: "M5 kernel (policy engine, grants, approvals)",
    body: "Pure policy engine with documented precedence (kill switch → deny-by-default → frozen-grant re-approval → injection flags → always-approve/high-risk → spend cap → approval mode), grants CRUD with frozen snapshots, live policy evaluation, workspace kill switch (effective immediately, gate ≤5s measured), and approvals with expiry + idempotent decisions. Property tests (fast-check) and mutation score 91.7% on the kernel (Stryker). Prompt-injection corpus v1: flagged content can never auto-allow.",
  },
  {
    date: "2026-12-09",
    title: "M4 search",
    body: "Hybrid search over the catalog: PostgreSQL full-text (tsvector) blended with pg_trgm similarity for typo tolerance, OR-token natural-language matching, filters and facet counts, and autocomplete. Measured on a 237-query labeled set: recall@10 0.94, NDCG@10 0.85, p95 latency 8 ms (docs/evidence/m4-search-eval.json). Search quality is re-measured by `pnpm search:eval` in apps/api. The Search tab now reads the real API.",
  },
  {
    date: "2026-12-08",
    title: "M2 catalog + package pipeline",
    body: "Package validator/scanner with stable rejection codes and a 31-fixture malicious corpus, Ed25519 signing over canonical JSON, idempotent admin-CLI imports (content-hash keyed), version lifecycle state machine with immutable published versions, and the public catalog API (agents, pinned versions, publishers, categories). Reference packages import and publish through the CLI.",
  },
  {
    date: "2026-12-08",
    title: "M0 foundations + M1 identity",
    body: "Monorepo (pnpm, TypeScript strict), PostgreSQL via Drizzle with applied migrations, Fastify API with fail-closed readiness, OpenAPI generation pipeline (13 paths), idempotent seed catalog (3 publishers, 6 agents), scrypt passwords + hashed server-side sessions, workspaces/members/invites with tenant isolation, hash-chained audit log. Marketing site refreshed at keepflow.in; developer docs launched at docs.keepflow.in with the previous site's GTM/GA4 wiring preserved.",
  },
  {
    date: "2026-12-08",
    title: "Storefront complete (frontend)",
    body: "Discover, Agents, Teams, Tools, agent detail with sandbox Try-It, Add/Hire flow, Run Console, Search, Charts, Compare, publisher pages, and the full workspace hub — with dark mode, command palette (⌘K), accessibility suite green, and visual baselines.",
  },
];

export default function ChangelogPage() {
  return (
    <>
      <h1>Changelog</h1>
      <p className="muted">
       Milestone-granular. If a feature is not listed here, it has not shipped
        yet — see Concepts/Security for what is planned.
      </p>
      {ENTRIES.map((e) => (
        <section key={e.title}>
          <h2>
            {e.title} <span className="muted">— {e.date}</span>
          </h2>
          <p>{e.body}</p>
        </section>
      ))}
    </>
  );
}
