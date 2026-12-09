import type { Metadata } from "next";
import { APP_URL, DOCS_URL } from "@/lib/site";

export const metadata: Metadata = {
  title: "Getting started",
  description:
    "Start building on AgentStore: accounts, workspaces, sessions, and the versioned JSON API.",
};

export default function GettingStartedPage() {
  return (
    <>
      <h1>Getting started</h1>
      <p>
        AgentStore is an app store for AI agents. Publishers list immutable
        agent versions; workspaces add a pinned version, review its
        permissions in plain language, and run it inside a sandbox under
        approval rules they control.
      </p>

      <div className="status-note">
        <strong>Status: early preview.</strong> Identity, workspaces, and the
        catalog foundation are live. Runs, billing, and the publisher
        pipeline arrive in later milestones — this site labels anything
        unimplemented as <strong>Planned</strong> instead of documenting
        fiction.
      </div>

      <h2>1. Create an account</h2>
      <p>
        Sign-up creates your user and a personal workspace, and starts a
        session (httpOnly cookie; the token is stored hashed server-side).
      </p>
      <pre>
        <code>{`curl -X POST ${APP_URL.replace("app.", "api.")}/v1/auth/signup \\
  -H "content-type: application/json" \\
  -d '{"email":"you@example.com","password":"12+ characters","name":"You"}'
# 201 { "userId": "...", "status": "authenticated" } + Set-Cookie`}</code>
      </pre>

      <h2>2. Workspaces are the tenancy boundary</h2>
      <p>
        Everything — members, installs, runs, billing, audit — belongs to a
        workspace. Roles are <code>owner</code>, <code>admin</code>, and{" "}
        <code>member</code>. Accessing another tenant&apos;s workspace id
        returns <code>404</code>, never <code>403</code>: existence is not
        leaked.
      </p>

      <h2>3. Errors are uniform</h2>
      <p>
        Every failure returns the same shape, so clients never parse prose:
      </p>
      <pre>
        <code>{`{ "error": { "code": "unauthorized", "message": "Sign in required." } }`}</code>
      </pre>

      <h2>Explore</h2>
      <ul className="card-grid">
        <li>
          <a href="/quickstart">
            <h2>Local quickstart</h2>
            <p>Clone, install, migrate, seed, and run the full stack locally.</p>
          </a>
        </li>
        <li>
          <a href="/authentication">
            <h2>Authentication</h2>
            <p>Signup, login, sessions, and your profile summary.</p>
          </a>
        </li>
        <li>
          <a href="/workspaces">
            <h2>Workspaces &amp; members</h2>
            <p>Tenancy boundary: roles, members, and invites.</p>
          </a>
        </li>
        <li>
          <a href="/catalog">
            <h2>Catalog</h2>
            <p>Browse published agents with filters and pinned versions.</p>
          </a>
        </li>
        <li>
          <a href="/search">
            <h2>Search</h2>
            <p>Hybrid full-text + typo-tolerant ranking, facets, autocomplete.</p>
          </a>
        </li>
        <li>
          <a href="/packages">
            <h2>Agent packages</h2>
            <p>Manifest format, validator rules, signing, admin CLI pipeline.</p>
          </a>
        </li>
        <li>
          <a href="/api">
            <h2>API reference</h2>
            <p>Every shipped endpoint, generated from the same schemas the server validates with.</p>
          </a>
        </li>
        <li>
          <a href="/errors">
            <h2>Errors</h2>
            <p>One error shape, stable codes, honest not-configured states.</p>
          </a>
        </li>
        <li>
          <a href="/concepts">
            <h2>Concepts</h2>
            <p>Permissions, approvals, audit log, versioning, and tenant isolation.</p>
          </a>
        </li>
        <li>
          <a href="/security">
            <h2>Security</h2>
            <p>How sessions, passwords, and audit integrity actually work.</p>
          </a>
        </li>
        <li>
          <a href="/changelog">
            <h2>Changelog</h2>
            <p>What shipped, milestone by milestone.</p>
          </a>
        </li>
      </ul>

      <p className="muted">
        The machine-readable OpenAPI 3 document is served by the API at{" "}
        <code>/openapi.json</code> and generated into the repository at{" "}
        <code>docs/openapi.generated.json</code> — see the{" "}
        <a href="/api">API reference</a> for the human-readable version.
        Docs domain: <code>{DOCS_URL}</code>.
      </p>
    </>
  );
}
