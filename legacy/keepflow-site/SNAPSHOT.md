# Legacy KeepFlow static site — snapshot 2026-12-08

Snapshot of https://github.com/MITfellow/Keepflow (main @ 813b676) taken
before the AgentStore monorepo replaced it, so the previous marketing
site stays recoverable from git history.

Intentionally excluded from this snapshot (contained backend credentials
and local server code, never needed for the public site):
- `supabase-config.js`
- `server.js`

Analytics wiring preserved into the new apps comes from this snapshot:
GTM container `GTM-W465H4F7` (published; contains the GA4 tag for
`G-11DHLHNSE7`). No Search Console verification token was present.
