import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "API reference",
  description:
    "AgentStore API reference: shipped endpoints for health, auth, session, me, and workspaces.",
};

type Row = {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  auth: string;
  desc: string;
};

const ROWS: Row[] = [
  { method: "GET", path: "/healthz", auth: "—", desc: "Liveness. Always ok while the process runs." },
  { method: "GET", path: "/readyz", auth: "—", desc: "Readiness. 200 only when the database answers a timed ping; 503 fail-closed otherwise." },
  { method: "GET", path: "/v1/meta", auth: "—", desc: "Which subsystems are configured (database, model provider, payments, SMTP) — honest not_configured states." },
  { method: "POST", path: "/v1/auth/signup", auth: "—", desc: "Create user + personal workspace + session. Password 12+ characters. 409 if the email exists." },
  { method: "POST", path: "/v1/auth/login", auth: "—", desc: "Sign in. Unknown email and wrong password return the same generic 401." },
  { method: "POST", path: "/v1/auth/logout", auth: "Session", desc: "Destroys the server-side session immediately." },
  { method: "GET", path: "/v1/auth/session", auth: "Session", desc: "Current user id, email, and name." },
  { method: "GET", path: "/v1/me", auth: "Session", desc: "Profile summary: plan, credits (minor units), country/region." },
  { method: "POST", path: "/v1/workspaces", auth: "Session", desc: "Create a workspace; caller becomes owner. Audited." },
  { method: "GET", path: "/v1/workspaces", auth: "Session", desc: "Workspaces the caller belongs to, with their role." },
  { method: "GET", path: "/v1/workspaces/{id}", auth: "Member", desc: "One workspace. Non-members get 404." },
  { method: "GET", path: "/v1/workspaces/{id}/members", auth: "Member", desc: "Members with emails, names, roles, joined-at." },
  { method: "POST", path: "/v1/workspaces/{id}/members", auth: "Owner/Admin", desc: "Add an existing user by userId with a role. Audited." },
  { method: "POST", path: "/v1/workspaces/{id}/invites", auth: "Owner/Admin", desc: "Create an email invite (7-day expiry). SMTP is not configured yet, so emailSent is false — no fake sends." },
  { method: "GET", path: "/v1/workspaces/{id}/invites", auth: "Owner/Admin", desc: "Pending (unaccepted) invites." },
  { method: "DELETE", path: "/v1/workspaces/{id}/invites/{inviteId}", auth: "Owner/Admin", desc: "Revoke a pending invite. 204." },
  { method: "GET", path: "/v1/agents", auth: "—", desc: "Public catalog: published agents only. Filters q, category, pricingModel; sort relevance|name|newest|rating; cursor pagination (limit ≤50)." },
  { method: "GET", path: "/v1/agents/{slug}", auth: "—", desc: "Agent detail at its latest published version. 404 when missing, unpublished, or suspended." },
  { method: "GET", path: "/v1/agents/{slug}/versions/{version}", auth: "—", desc: "Agent detail pinned to one published version." },
  { method: "GET", path: "/v1/publishers/{slug}", auth: "—", desc: "Publisher profile with computed published-agent count." },
  { method: "GET", path: "/v1/categories", auth: "—", desc: "Categories across published agents with counts." },
  { method: "GET", path: "/v1/search", auth: "—", desc: "Hybrid search (full-text + trigram typo tolerance) over published agents and publishers. Params: q, type, category, pricingModel, minRating, verified, autonomy, modelTier, maxCostMinor, maxTaskSeconds, sort, cursor, limit. Teams/tools sections are empty until their milestones." },
  { method: "GET", path: "/v1/search/autocomplete", auth: "—", desc: "Prefix/typo-tolerant suggestions: agents, publishers, use-case categories." },
  { method: "GET", path: "/v1/search/facets", auth: "—", desc: "Facet counts (categories, pricing models, tiers, autonomy, verified) over the matched set." },
  { method: "POST", path: "/v1/workspaces/{id}/grants", auth: "Owner/Admin", desc: "Create a permission grant (optionally frozen with a snapshot). Audited." },
  { method: "GET", path: "/v1/workspaces/{id}/grants", auth: "Member", desc: "List grants; ?state=active|revoked." },
  { method: "DELETE", path: "/v1/workspaces/{id}/grants/{grantId}", auth: "Owner/Admin", desc: "Revoke a grant (soft). 204." },
  { method: "POST", path: "/v1/workspaces/{id}/policy/evaluate", auth: "Member", desc: "Kernel decision for an action: allow | deny | needs_approval with a stable code. Untrusted text is injection-scanned first." },
  { method: "PATCH", path: "/v1/workspaces/{id}/kill-switch", auth: "Owner/Admin", desc: "Toggle the workspace kill switch — takes effect on the next policy evaluation. Audited." },
  { method: "POST", path: "/v1/workspaces/{id}/runs/{runId}/approvals", auth: "Member", desc: "Create an approval request (30-min default expiry)." },
  { method: "GET", path: "/v1/workspaces/{id}/approvals", auth: "Member", desc: "List approvals; pending past expiry lazily become expired (default deny)." },
  { method: "POST", path: "/v1/approvals/{id}/decide", auth: "Member", desc: "Approve/edit/deny. Idempotent for the same decision; 409 on conflict or expiry." },
  { method: "GET", path: "/v1/tools", auth: "—", desc: "First-party tool registry (12 tools). ?type= filters. connectionState is null on public reads." },
  { method: "GET", path: "/v1/tools/{slug}", auth: "—", desc: "One registered tool with its scopes." },
  { method: "POST", path: "/v1/workspaces/{id}/tools/{toolSlug}/connect", auth: "Member", desc: "Connect a tool (stand-in provider): credential vault-encrypted (AES-256-GCM envelope), never returned. Audited." },
  { method: "GET", path: "/v1/workspaces/{id}/tools", auth: "Member", desc: "Registry with this workspace's connection states." },
  { method: "DELETE", path: "/v1/workspaces/{id}/tools/{toolSlug}/connect", auth: "Member", desc: "Revoke: ciphertext wiped, state revoked. 204." },
  { method: "POST", path: "/v1/workspaces/{id}/tools/{toolSlug}/execute", auth: "Member", desc: "Policy-checked execution. allow→executed (stand-in, secret-redacted result), needs_approval→approval created, deny→outcome deny. URL params pass the SSRF egress guard (403 ssrf_blocked)." },
  { method: "POST", path: "/v1/workspaces/{id}/runs", auth: "Member", desc: "Create + execute a run (idempotent via idempotencyKey). Synchronous v1 execution; lifecycle queued→starting→running⇄waiting_approval→completed|failed|stopped." },
  { method: "GET", path: "/v1/runs", auth: "Member", desc: "List runs for ?workspaceId= (optional ?status=)." },
  { method: "GET", path: "/v1/runs/{id}", auth: "Member", desc: "Run detail incl. cost and output (provider kind reported honestly)." },
  { method: "GET", path: "/v1/runs/{id}/events", auth: "Member", desc: "Append-only run events (contract-typed)." },
  { method: "GET", path: "/v1/runs/{id}/events/stream", auth: "Member", desc: "SSE replay of run events (text/event-stream)." },
  { method: "POST", path: "/v1/runs/{id}/resume", auth: "Member", desc: "Resume after approval: approved→runs the approved step and completes; denied/expired→failed (default deny)." },
  { method: "POST", path: "/v1/runs/{id}/stop", auth: "Member", desc: "Stop a non-terminal run immediately (stopLatencyMs in response)." },
  { method: "GET", path: "/v1/billing/ledger", auth: "Member", desc: "Credits-ledger entries (newest first). ?workspaceId= optional (defaults to your newest workspace)." },
  { method: "GET", path: "/v1/billing/invoices", auth: "Member", desc: "Invoices with state open|paid|void." },
  { method: "POST", path: "/v1/billing/topup", auth: "Member", desc: "Start a test-mode top-up checkout (100–1,000,000 minor units). Webhook confirmation credits the balance." },
  { method: "GET", path: "/v1/billing/subscriptions", auth: "Member", desc: "Workspace subscriptions with plan names." },
  { method: "POST", path: "/v1/billing/subscriptions", auth: "Member", desc: "Start a plan subscription (plus/pro/team; test-mode checkout + invoice)." },
  { method: "DELETE", path: "/v1/billing/subscriptions/{id}", auth: "Member", desc: "Cancel at period end." },
  { method: "GET", path: "/v1/billing/payment-methods", auth: "Member", desc: "Saved payment methods (brand + last4 only — full numbers are never accepted)." },
  { method: "POST", path: "/v1/billing/payment-methods", auth: "Member", desc: "Add a payment method (last4 + expiry)." },
  { method: "POST", path: "/v1/redeem", auth: "Member", desc: "Redeem a code → credits. Single-use; second redeem conflicts (409)." },
  { method: "GET", path: "/v1/billing/reconcile", auth: "Member", desc: "Reconciliation report: per-transaction balance, holds integrity, invoice/revenue matching." },
  { method: "POST", path: "/v1/billing/webhooks/{provider}", auth: "HMAC", desc: "Provider webhooks, signature-verified, deduped by event id (replays are no-ops; out-of-order renewals defer safely)." },
  { method: "POST", path: "/v1/workspaces/{id}/installations", auth: "Member", desc: "Install an agent at a pinned published version; manifest permissions become frozen grants. Re-install is idempotent." },
  { method: "GET", path: "/v1/workspaces/{id}/installations", auth: "Member", desc: "Installations with updateAvailable + newScopes computed server-side." },
  { method: "PATCH", path: "/v1/workspaces/{id}/installations/{installationId}", auth: "Member", desc: "Pause/resume, approval mode, spend cap, custom instructions." },
  { method: "DELETE", path: "/v1/workspaces/{id}/installations/{installationId}", auth: "Member", desc: "Remove: grants revoked, schedules deleted, run history preserved unlinked. 204." },
  { method: "GET", path: "/v1/workspaces/{id}/updates", auth: "Member", desc: "Installations with a newer published version available." },
  { method: "POST", path: "/v1/workspaces/{id}/updates/apply", auth: "Member", desc: "Apply an update. New/changed permissions require approval first (needsApproval + approvalId), then re-apply." },
  { method: "POST", path: "/v1/workspaces/{id}/agents/{slug}/trials", auth: "Member", desc: "Dry-run trial on sample-safe execution (no real tool calls). Server-counted limit (default 3/agent; 403 when exhausted)." },
  { method: "POST", path: "/v1/workspaces/{id}/schedules", auth: "Member", desc: "Create a once/cron/trigger schedule (UTC cron). Cron validated at creation." },
  { method: "GET", path: "/v1/workspaces/{id}/schedules", auth: "Member", desc: "Schedules, soonest first." },
  { method: "PATCH", path: "/v1/workspaces/{id}/schedules/{scheduleId}", auth: "Member", desc: "Pause/resume/delete a schedule." },
  { method: "POST", path: "/v1/workspaces/{id}/schedules/run-due", auth: "Member", desc: "Execute all due active schedules now (the durable scheduler entry point)." },
  { method: "POST", path: "/v1/agents/{slug}/waitlist", auth: "—", desc: "Join a waitlist (idempotent per agent+email)." },
  { method: "GET", path: "/v1/workspaces/{id}/waitlist", auth: "Member", desc: "Your workspace's waitlist signups." },
  { method: "GET", path: "/v1/agents/{slug}/reviews", auth: "Optional", desc: "Reviews sorted most_helpful|newest|highest|lowest. verifiedRun computed from logged completed runs; votedHelpful reflects your session when present." },
  { method: "POST", path: "/v1/agents/{slug}/reviews", auth: "Session", desc: "Create/update your review (one per user per agent, upsert)." },
  { method: "POST", path: "/v1/reviews/{id}/votes", auth: "Session", desc: "Toggle a helpful vote." },
  { method: "GET", path: "/v1/agents/{slug}/stats", auth: "—", desc: "Run-derived success stats: completed/failed counts, successRate, sampleSize, computedAt." },
  { method: "GET", path: "/v1/agents/{slug}/trust", auth: "—", desc: "Trust score 0–100 (success 40% · rating 30% · eval 20% · confidence 10%) or null 'Not enough runs yet' under 10 samples." },
  { method: "GET", path: "/v1/agents/{slug}/evals", auth: "—", desc: "Latest stored eval result per suite (score + sampleSize + date)." },
  { method: "POST", path: "/v1/agents/{slug}/evals/run", auth: "Admin", desc: "Run the eval suite (dry-run tasks through the runtime). Reproducible on the deterministic provider." },
  { method: "GET", path: "/v1/agents/{slug}/related", auth: "—", desc: "Related agents from the same primary category, excluding self." },
  { method: "GET", path: "/v1/teams", auth: "—", desc: "Registered teams (DAG definitions validated at import)." },
  { method: "GET", path: "/v1/teams/{slug}", auth: "—", desc: "One team: members, edges, handoffs." },
  { method: "POST", path: "/v1/teams", auth: "Admin", desc: "Import a team definition (admin). Cycles/fan-out/depth/budget violations rejected." },
  { method: "POST", path: "/v1/workspaces/{id}/teams/{slug}/install", auth: "Member", desc: "Install all members at pinned versions; returns combined permissions for one review." },
  { method: "POST", path: "/v1/workspaces/{id}/teams/{slug}/runs", auth: "Member", desc: "Execute in topo order with a shared budget; per-node traces. Pauses when a node needs approval." },
  { method: "GET", path: "/v1/workspaces/{id}/team-runs/{runId}", auth: "Member", desc: "Team run state + node traces." },
  { method: "POST", path: "/v1/workspaces/{id}/team-runs/{runId}/resume", auth: "Member", desc: "Resume after the paused node's approval decision." },
  { method: "GET", path: "/v1/workspaces/{id}/audit", auth: "Member", desc: "Hash-chained audit log for the workspace (newest first)." },
  { method: "GET", path: "/v1/workspaces/{id}/audit/export", auth: "Member", desc: "Audit log as a JSON download." },
  { method: "GET", path: "/v1/workspaces/{id}/notifications", auth: "Member", desc: "Your notifications in this workspace." },
  { method: "POST", path: "/v1/workspaces/{id}/notifications/read-all", auth: "Member", desc: "Mark all your notifications read." },
  { method: "PATCH", path: "/v1/workspaces/{id}/settings", auth: "Owner/Admin", desc: "Workspace name, country/region, default approval mode. Audited." },
  { method: "GET", path: "/v1/me/export", auth: "Session", desc: "Full data export bundle (JSON download): profile, workspaces, installations, ledger, reviews." },
  { method: "DELETE", path: "/v1/me/run-history", auth: "Session", desc: "Delete run history across workspaces you own." },
  { method: "DELETE", path: "/v1/me", auth: "Session", desc: "Delete your account and owned workspace data. Requires { confirm: true }." },
];

export default function ApiPage() {
  return (
    <>
      <h1>API reference</h1>
      <p>
        Base URL is versioned under <code>/v1</code>. Authentication is an
        httpOnly session cookie issued by signup/login. Request and response
        schemas in the generated OpenAPI document come from the same Zod
        schemas the handlers validate with — docs cannot drift from code.
      </p>

      <div className="status-note">
        <strong>Implemented today:</strong> health/readiness/meta, auth,
        session, me, workspaces, members, invites, the public catalog
        (agents, pinned versions, publishers, categories), hybrid
        search (FTS + trigram) with autocomplete and facets, and the M5
        kernel (grants, policy evaluation, kill switch, approvals).{" "}
        <strong>Planned:</strong> installs, runs + approvals + streaming,
        billing, reviews, teams. Planned endpoints are not listed here until
        they exist.
      </div>

      <table className="api-table">
        <caption className="visually-hidden">
          Shipped AgentStore API endpoints: method, path, authentication, and
          description
        </caption>
        <thead>
          <tr>
            <th scope="col">Method</th>
            <th scope="col">Path</th>
            <th scope="col">Auth</th>
            <th scope="col">Description</th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map((r) => (
            <tr key={`${r.method} ${r.path}`}>
              <td data-label="Method">
                <span className={`method method-${r.method.toLowerCase()}`}>{r.method}</span>
              </td>
              <td data-label="Path">
                <code>{r.path}</code>
              </td>
              <td data-label="Auth">{r.auth}</td>
              <td data-label="Description">{r.desc}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Errors</h2>
      <p>
        All errors use one shape:{" "}
        <code>{`{ "error": { "code": "...", "message": "..." } }`}</code>. Codes
        in use: <code>validation_error</code>, <code>unauthorized</code>,{" "}
        <code>invalid_credentials</code>, <code>conflict</code>,{" "}
        <code>not_found</code>, <code>not_configured</code>,{" "}
        <code>server_error</code>. Unknown internal errors are generic — stack
        traces never reach clients.
      </p>

      <h2>Machine-readable spec</h2>
      <p>
        <code>GET /openapi.json</code> on the API serves the full OpenAPI 3
        document generated from route schemas; the repository copy lives at{" "}
        <code>docs/openapi.generated.json</code> and is regenerated by{" "}
        <code>pnpm --filter @agentstore/api openapi:generate</code>.
      </p>
    </>
  );
}
