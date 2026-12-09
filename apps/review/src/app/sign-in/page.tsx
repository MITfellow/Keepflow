import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Sign in",
};

/**
 * Reviewer sign-in gate (D0 shell). Sign-in is intentionally impossible
 * until D6 wires organization SSO + hardware-key enrollment, checked
 * server-side on every /dev/v1 review call. No admin-flag shortcut.
 */
export default function SignInPage() {
  return (
    <div className="page">
      <h1>Sign in</h1>
      <section className="panel" aria-labelledby="sign-in-heading">
        <h2 id="sign-in-heading">Reviewer access is not configured</h2>
        <p>
          Reviewer sign-in via organization SSO + hardware key is not
          configured in this environment.
        </p>
        <p>
          <button type="button" className="btn btn-primary" disabled>
            Sign in with SSO
          </button>
        </p>
        <p className="note">
          D6 wires the identity provider (OIDC) and the WebAuthn/FIDO2
          hardware-key enrollment, checked server-side on every review
          call. Until then, no review decisions can be taken here.
        </p>
      </section>
      <section aria-labelledby="operator-heading">
        <h2 id="operator-heading">For operators</h2>
        <ul>
          <li>
            Do not deploy this app publicly or on a shared host until SSO,
            hardware-key enrollment, and internal-only network policy are
            in place — see the README.
          </li>
          <li>
            Configure the organization IdP and hardware-key enrollment in
            D6; every <code>/dev/v1</code> review call must prove both
            server-side.
          </li>
          <li>
            Never use an admin-flag or password-only session as a
            substitute for the hardware-key gate.
          </li>
        </ul>
      </section>
    </div>
  );
}
