import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Authentication",
  description:
    "AgentStore authentication: signup, login, sessions, logout, and /v1/me.",
};

export default function AuthenticationPage() {
  return (
    <>
      <h1>Authentication</h1>
      <p>
        Accounts use email + password. Passwords are hashed with scrypt
        (per-password salt); sessions are opaque tokens in httpOnly
        cookies, stored server-side as SHA-256 hashes, valid 30 days,
        revocable immediately on logout. No JWTs in local storage.
      </p>

      <h2>Sign up</h2>
      <p>
        Creates the user, a personal workspace (caller is owner), an
        audit entry, and a session cookie.
      </p>
      <pre>
        <code>{`POST /v1/auth/signup
{ "email": "you@example.com", "password": "12+ characters", "name": "You" }

201 { "userId": "…", "status": "authenticated" }
Set-Cookie: as_session=<token>; HttpOnly; SameSite=Lax; Path=/`}</code>
      </pre>
      <ul>
        <li>Password: 12–200 characters.</li>
        <li>Duplicate email: <code>409 conflict</code> — “Sign in instead.”</li>
      </ul>

      <h2>Sign in</h2>
      <pre>
        <code>{`POST /v1/auth/login
{ "email": "you@example.com", "password": "…" }

200 { "userId": "…", "status": "authenticated" }   + session cookie`}</code>
      </pre>
      <p>
        Unknown email and wrong password return the <em>identical</em>{" "}
        <code>401 invalid_credentials</code> — accounts cannot be
        enumerated from responses.
      </p>

      <h2>Session probe and logout</h2>
      <pre>
        <code>{`GET  /v1/auth/session   ->  200 { userId, email, name }        (401 when signed out)
POST /v1/auth/logout    ->  200 { signedOut: true }            (destroys the session row)`}</code>
      </pre>

      <h2>Your profile summary</h2>
      <pre>
        <code>{`GET /v1/me
200 {
  "userId": "…", "name": "You", "email": "you@example.com",
  "plan": "free",            // from the active subscription, else "free"
  "creditsMinor": 0,         // integer minor units
  "countryRegion": "IN"      // from your newest workspace
}`}</code>
      </pre>

      <div className="status-note">
        <strong>Planned:</strong> passkeys, TOTP, email recovery (needs
        SMTP), and scoped API tokens. Until then, password + session is
        the only method — the UI labels recovery honestly.
      </div>
    </>
  );
}
