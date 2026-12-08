import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Security",
  description:
    "AgentStore security model: password hashing, session handling, audit integrity, and disclosure.",
};

export default function SecurityPage() {
  return (
    <>
      <h1>Security</h1>
      <p>
        How the shipped pieces actually protect accounts and data. Anything
        not yet built is labeled planned, not implied.
      </p>

      <h2>Passwords</h2>
      <p>
        Passwords are hashed with scrypt (per-password random salt), never
        stored or logged in plaintext. Login failures are generic: unknown
        email and wrong password return the identical error, so accounts
        cannot be enumerated.
      </p>

      <h2>Sessions</h2>
      <p>
        Sessions are opaque random tokens delivered in httpOnly cookies.
        Only a SHA-256 hash of the token is stored server-side, sessions
        expire (30 days), and logout or expiry invalidates them immediately
        — there are no long-lived bearer tokens to steal from local storage.
      </p>

      <h2>Authorization</h2>
      <p>
        Every sensitive route checks authentication and workspace membership
        on the server. Client-supplied identity fields are ignored.
        Non-members receive <code>404</code> for workspace resources.
        Invites are single-token, hashed at rest, expire in 7 days, and are
        revocable by owners/admins.
      </p>

      <h2>Audit integrity</h2>
      <p>
        Audit entries form a hash chain: each entry&apos;s hash covers its
        own content plus the previous entry&apos;s hash. Tampering with
        history breaks verification. Logs carry safe summaries only — no
        secrets, no payload bodies, no personal data beyond the actor
        identity needed for accountability.
      </p>

      <h2>Output and input safety</h2>
      <p>
        All input is validated at the boundary (Zod schemas shared between
        client and server). Publisher-supplied text is rendered as escaped
        plain text — never as HTML — and agent output is treated as
        untrusted input everywhere it lands.
      </p>

      <h2>Planned (not yet shipped)</h2>
      <ul>
        <li>Passkeys and TOTP two-factor auth; email recovery via SMTP.</li>
        <li>API tokens with scopes for programmatic access.</li>
        <li>Row-level-security tenancy tests enforced in CI.</li>
        <li>Sandbox runner with egress controls (SSRF suite) before any agent executes.</li>
      </ul>

      <h2>Reporting a vulnerability</h2>
      <p>
        AgentStore is in early preview. Until a dedicated security contact is
        published, please reach the team through the main site at{" "}
        <a href="https://keepflow.in">keepflow.in</a> and mark the message
        “security.” We would rather hear about a problem privately and fix
        it than learn about it in public.
      </p>
    </>
  );
}
