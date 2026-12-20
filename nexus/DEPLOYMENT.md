# Deployment

Use Node 20.19+ or 22.12+. Run `npm ci`, `npm run build`, then `node server.mjs` from project root. Default port 4173. Set PORT, SITE_URL (public HTTPS origin, no trailing slash), and DATA_DIR (absolute persistent private directory outside the repository). Restart after rebuilding. Serve via TLS with compression and request limits. The Node server includes route fallback, 404 status, sitemap, robots, canonical metadata and POST /api/requests.

The API validates JSON, requires consent, limits submissions per socket IP (ten per minute, in-memory), and appends requests to requests.jsonl in DATA_DIR or ~/.nexus-requests. No emails are sent. Configure restricted ownership, encrypted storage, retention and deletion procedures, monitoring and backups. Behind a proxy use a trusted edge rate limiter; socket addresses alone may represent a shared proxy. Use a proper shared data store and limiter before horizontal scaling. Do not expose development servers or the storage directory. Harden the inline script CSP with hashes when moving beyond the single-file build.

For static hosting use dist with a history fallback to index.html. Proxy /api/requests to the Node service, otherwise the forms will report failure. Static hosting also needs its own sitemap, robots and canonical handling. Vite dev/preview alone do not provide the backend. Never put private assets under public/.

For browser checks install Chromium with `npx playwright install --with-deps chromium`. Start the Node server on 4173 with a disposable DATA_DIR, then run `node checks.mjs`. This writes sample submissions; do not run against a production data directory.
