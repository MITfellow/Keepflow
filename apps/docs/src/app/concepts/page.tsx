import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Concepts",
  description:
    "AgentStore concepts: deny-by-default permissions, approvals, audit log, immutable versions, tenant isolation.",
};

export default function ConceptsPage() {
  return (
    <>
      <h1>Concepts</h1>
      <p>
        Trust is the product. These are the rules the platform is built on —
        each one is enforced server-side, not just described in UI copy.
      </p>

      <h2>Permissions: deny by default</h2>
      <p>
        An agent can do only what its approved permission scopes allow, in
        plain language: “Can read your calendar. Cannot send email.” Scopes
        are scoped, user-approved, and revocable at any time. Adding a scope
        later requires fresh approval — permissions never widen silently.
      </p>

      <h2>Approvals</h2>
      <p>
        Workspaces choose an approval mode (ask every time, ask when risky,
        or autonomous for low-risk work). Risky actions pause with a preview
        of exactly what will happen, and approvals expire. Every decision —
        approved, edited, denied — is logged.
      </p>

      <h2>Audit log</h2>
      <p>
        Every agent action and every sensitive platform action is recorded:
        who, what, when, a safe input summary, and the result. Entries are
        hash-chained (each entry commits to the previous entry&apos;s hash),
        so silent edits break the chain. Secrets and payload bodies are
        never written to the log.
      </p>

      <h2>Versions are immutable</h2>
      <p>
        Installing pins an exact published version. A published version never
        changes; fixes are new versions that pass review again. Updates are
        always opt-in, with permission re-approval when scopes change.
      </p>

      <h2>Tenant isolation</h2>
      <p>
        Workspaces are the isolation boundary. One workspace&apos;s data and
        credentials are never reachable by another workspace&apos;s runs or
        by any agent. Cross-tenant ids return <code>404</code>, so resource
        existence is not leaked either.
      </p>

      <h2>Money in minor units</h2>
      <p>
        Amounts are integers in the smallest currency unit (paise, cents) —
        never floats. Flows that can run twice (webhooks, jobs, charges) are
        idempotent and auditable.
      </p>

      <h2>Honest states</h2>
      <p>
        <code>listed</code>, <code>reviewed</code>, <code>verified</code>,{" "}
        <code>saved</code>, and <code>runnable</code> are different claims and
        are never conflated. Success rates always show sample size and date,
        or “Not enough runs yet.” Unconfigured subsystems report{" "}
        <code>not_configured</code> instead of faking success.
      </p>
    </>
  );
}
