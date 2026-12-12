import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Errors",
  description:
    "AgentStore error contract: one shape, stable codes, and what each status means.",
};

export default function ErrorsPage() {
  return (
    <>
      <h1>Errors</h1>
      <p>
        Every failure returns the same shape — clients never parse
        prose:
      </p>
      <pre>
        <code>{`{ "error": { "code": "unauthorized", "message": "Sign in required." } }`}</code>
      </pre>

      <table className="api-table">
        <caption className="visually-hidden">
          HTTP status codes and stable error codes returned by the API
        </caption>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col">Code</th>
            <th scope="col">When</th>
          </tr>
        </thead>
        <tbody>
          <tr><td>400</td><td><code>validation_error</code></td><td>Malformed or failing request parameters (includes invalid pagination cursors).</td></tr>
          <tr><td>401</td><td><code>unauthorized</code></td><td>Missing or expired session on an authenticated route.</td></tr>
          <tr><td>401</td><td><code>invalid_credentials</code></td><td>Login failed — identical for unknown email and wrong password.</td></tr>
          <tr><td>404</td><td><code>not_found</code></td><td>Resource doesn&apos;t exist, isn&apos;t published, or isn&apos;t yours (existence is never leaked).</td></tr>
          <tr><td>409</td><td><code>conflict</code></td><td>Duplicate email, already a member, or version content conflict.</td></tr>
          <tr><td>500</td><td><code>server_error</code></td><td>Unexpected failure. Message stays generic — internals never leak.</td></tr>
          <tr><td>503</td><td><code>not_configured</code></td><td>The subsystem (usually the database) isn&apos;t configured in this environment.</td></tr>
        </tbody>
      </table>

      <h2>Package import errors</h2>
      <p>
        Imports add stable codes on top of the same envelope (via the
        admin CLI / operator API): <code>package_invalid</code> (with
        per-field issues), <code>signature_missing</code>,{" "}
        <code>key_untrusted</code>, <code>signature_invalid</code>,{" "}
        <code>version_conflict</code>, <code>invalid_transition</code>,{" "}
        <code>version_immutable</code>. See{" "}
        <a href="/packages">Agent packages</a>.
      </p>

      <h2>Honest states, not errors</h2>
      <p>
        Some <code>200</code> responses carry explicit non-success
        states instead of pretending: <code>/v1/meta</code> reports{" "}
        <code>not_configured</code> per subsystem; invite creation
        reports <code>emailSent: false</code> until SMTP exists; search
        returns empty <code>teams</code>/<code>tools</code> sections
        until those milestones ship.
      </p>
    </>
  );
}
