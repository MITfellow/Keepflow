import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Local quickstart",
  description:
    "Run AgentStore locally: Node 22 + pnpm, PostgreSQL, migrations, seed, API and web dev servers.",
};

export default function QuickstartPage() {
  return (
    <>
      <h1>Local quickstart</h1>
      <p>
        The stack is a pnpm/TypeScript monorepo: Next.js web app, Fastify
        API, PostgreSQL via Drizzle. This page runs everything on one
        machine with loopback-only servers.
      </p>

      <h2>Prerequisites</h2>
      <ol>
        <li>
          <strong>Node.js 22</strong> and <strong>pnpm 10.20</strong> (via
          corepack: <code>corepack enable</code> picks the pinned version
          from <code>packageManager</code>).
        </li>
        <li>
          <strong>PostgreSQL</strong> reachable at <code>DATABASE_URL</code>.
          On Windows/WSL2: install <code>postgresql</code> in Ubuntu,
          start the service, create role/db{" "}
          <code>agentstore</code>. Keep WSL alive while developing
          (<code>wsl -d Ubuntu -- sleep infinity</code> in a spare
          terminal) so localhost forwarding stays up.
        </li>
      </ol>

      <h2>Install, migrate, seed</h2>
      <pre>
        <code>{`git clone https://github.com/MITfellow/Keepflow.git agentstore
cd agentstore
corepack enable
pnpm install --frozen-lockfile

# apps/api/.env.example -> your environment (never commit real secrets)
export DATABASE_URL=postgres://agentstore:agentstore_dev@127.0.0.1:5432/agentstore

pnpm --filter @agentstore/api db:migrate   # applies committed Drizzle migrations
pnpm --filter @agentstore/api db:seed      # idempotent reference catalog (safe to re-run)`}</code>
      </pre>

      <h2>Run it</h2>
      <pre>
        <code>{`# Terminal 1 — API on http://127.0.0.1:8080
pnpm --filter @agentstore/api dev

# Terminal 2 — Web on http://127.0.0.1:3100 (real catalog mode)
NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:8080 pnpm --filter @agentstore/web dev --port 3100

curl http://127.0.0.1:8080/readyz
# { "status": "ok", "service": "api", "version": "0.1.0-m0" }`}</code>
      </pre>
      <p>
        Without <code>NEXT_PUBLIC_API_BASE_URL</code>, the web app runs
        against its built-in mock catalog (deterministic seed) — useful
        for UI work and e2e. With it set, catalog/search reads go to the
        real API and the mock worker stands down.
      </p>

      <h2>Verify before committing</h2>
      <pre>
        <code>{`pnpm verify   # web lint+typecheck+tests+build, API typecheck+lint+tests,
              # marketing/docs lint+typecheck`}</code>
      </pre>
      <p>
        API tests that need the database skip honestly when{" "}
        <code>DATABASE_URL</code> is unset — they never fake a pass.
      </p>

      <h2>Environment variables (API)</h2>
      <table className="api-table">
        <caption className="visually-hidden">
          API environment variables and what each one means
        </caption>
        <thead>
          <tr>
            <th scope="col">Variable</th>
            <th scope="col">Meaning</th>
          </tr>
        </thead>
        <tbody>
          <tr><td><code>DATABASE_URL</code></td><td>PostgreSQL connection string. Unset ⇒ <code>/readyz</code> is 503 and DB routes reply <code>not_configured</code>.</td></tr>
          <tr><td><code>HOST</code> / <code>PORT</code></td><td>Bind address (default <code>127.0.0.1:8080</code>, loopback only).</td></tr>
          <tr><td><code>CORS_ORIGIN</code></td><td>Comma-separated allowed origins (credentials enabled; wildcard refused). Defaults to local web origins.</td></tr>
          <tr><td><code>SIGNING_KEYS_JSON</code></td><td>Map of <code>keyId → trusted Ed25519 public PEM</code> for package imports.</td></tr>
          <tr><td><code>MODEL_API_KEY</code>, <code>PAYMENT_PROVIDER_KEY</code>, <code>SMTP_URL</code></td><td>Presence is reported honestly in <code>/v1/meta</code> as <code>configured</code> / <code>not_configured</code>.</td></tr>
        </tbody>
      </table>

      <div className="status-note">
        <strong>Production hosting:</strong> see <code>render.yaml</code> in
        the repo root — three services (marketing static, docs static,
        web app) with pinned Node 22 + pnpm via corepack.
      </div>
    </>
  );
}
