# @agentstore/local-core

Local Core companion daemon (Phase 2 Program B v1, ADR-0017): loopback-only
token custody, cloud catalog proxy, and local agent project discovery.
Agent execution stays in the cloud sandbox; this package runs no agents
and has zero runtime dependencies (Node stdlib only).

## Run

```powershell
pnpm install           # from the repo root, once
pnpm --filter @agentstore/local-core build
pnpm --filter @agentstore/local-core start   # listens on http://127.0.0.1:4317
```

Then pair it (token read from an env var, never argv, never echoed):

```powershell
$env:AGENTSTORE_TOKEN = "<portal token>"
agentstore local pair --token-env AGENTSTORE_TOKEN
```

## Configuration (env)

| Variable | Default |
|---|---|
| `LOCAL_CORE_PORT` | `4317` (1–65535) |
| `LOCAL_CORE_CLOUD_URL` | `http://127.0.0.1:8080` |
| `LOCAL_CORE_DATA_DIR` | `%LOCALAPPDATA%\AgentStore\local-core` (Windows) / `~/.local/share/agentstore-local-core` |
| `LOCAL_CORE_AGENTS_DIRS` | `./agents` (path-list, `;` on Windows / `:` on POSIX) |
| `AGENTSTORE_HOME` | `~/.agentstore` (shared with the CLI; threads are read from `<home>/sessions`) |

The paired token lives in `<dataDir>/config.json` (mode `0600`
best-effort, atomic tmp+rename write). It is never returned by a read
API and never logged.

## Contract

Frozen in `docs/adr/ADR-0017-phase2-scope-and-companions.md`
(Local Core contract v1): `GET /v1/health`, `GET /v1/status`,
`POST /v1/pair`, `GET /v1/agents` (cloud proxy), `GET /v1/local-agents`,
`GET /`, `/app.js`, `/app.css`. Shell assets are string constants in
`src/ui.ts` (no asset files). Test/typecheck:

### Threads on this device (local sessions, read-only)

`GET /v1/sessions?limit=<n>` and `GET /v1/sessions/:id` expose the
CLI's local JSONL session store (ADR-0019) in the desktop shell.
Both sides share one home: `$AGENTSTORE_HOME` when set, else
`~/.agentstore` — the same default the CLI uses — so a thread saved
by `agentstore` in a project folder appears here with no extra setup.
Local Core only reads that store; it never writes to it.

- `GET /v1/sessions` → `{sessions, total, skipped}` sorted by
  `updatedAt` descending. Each summary is
  `{id, title, agentEntry, projectPath, mode, status, updatedAt,
  messageCount}`. `limit` defaults to 50 (0–200). The scan reads at
  most 200 `.jsonl` files and at most 5 MiB per file; corrupt,
  unreadable, or over-cap files are counted in `skipped`, never
  thrown. A missing sessions directory is an empty list.
- `GET /v1/sessions/:id` → the folded meta fields plus `{messages,
  truncated}`. The id must be UUID-shaped (anything else, including
  traversal attempts, is `404 session_not_found`). Messages are
  capped at 200 and each body at 4000 chars
  (`truncated: true` per message when cut; the top-level `truncated`
  flag covers both cuts).
- `GET /v1/status` additionally reports `sessions: {count}` — a
  directory-entry count of `.jsonl` files only (no file reads), so
  status stays cheap; a missing directory counts as 0.

Like the other GET routes these sit behind the Host allowlist and
need no `x-agentstore-core` header; responses carry
`Cache-Control: no-store`. The shell's "Threads on this device"
section lists title (or "(untitled)"), project folder, updated date,
and message count per thread, and shows a transcript (textContent
only) when a row is opened.

```powershell
pnpm --filter @agentstore/local-core test
pnpm --filter @agentstore/local-core typecheck
```
