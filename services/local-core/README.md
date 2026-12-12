# @agentstore/local-core

Local Core companion daemon (Phase 2 Program B v1, ADR-0017): loopback-only
token custody, cloud catalog proxy, local agent project discovery, and
headless local tasks spawned through the agentstore CLI harness on this
device (see "Local tasks" below). Cloud catalog agents still run in the
cloud sandbox. This package has zero runtime dependencies (Node stdlib
only).

Every `/v1/*` route except `GET /v1/health` requires the per-install
core token (`x-agentstore-core-token`, see "Core token" below) — any
local process on this machine is not trusted by default (security
review D-01/D-09).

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
| `AGENTSTORE_CLI_DIST` | repo-relative `packages/cli/dist/cli.js` (task spawning; missing dist = `503 cli_unavailable`, never a silent fallback) |
| `LOCAL_CORE_TASK_CWD` | core process cwd (working directory for spawned CLI tasks) |
| `LOCAL_CORE_ALLOW_UNPAIRED_TASKS` | unset (dev escape only: `1` allows task/chat creation while unpaired; `GET /v1/status` reports `unpairedTasksAllowed`) |
| `LOCAL_CORE_AGENT_ROOTS` | unset (extra allowlist roots for explicit `agentEntry` paths; `;` on Windows / `:` on POSIX) |

`LOCAL_CORE_CLOUD_URL` must be `https://…`, or `http://` on loopback
(`127.0.0.1` / `localhost` / `[::1]`) — plain http to a remote host
would send the paired bearer token in cleartext, so startup refuses
it (D-10). The same rule applies to `cloudBaseUrl` at pair time
(`400 validation_error`).

The paired token lives in `<dataDir>/config.json` (mode `0600`
best-effort, atomic tmp+rename write). It is never returned by a read
API and never logged.

### Core token (per-install loopback API credential)

`<dataDir>/core-token.txt` holds 32 random bytes hex-encoded, mode
`0600` best-effort, generated before the server listens (`loadCoreToken`
in `src/store.ts`). All `/v1/*` routes except `GET /v1/health` require
header `x-agentstore-core-token: <token>` (compared with
`timingSafeEqual`): missing → `401 core_token_required`, mismatch →
`403 core_token_invalid`. Mutations additionally keep the pre-existing
`x-agentstore-core: 1` header requirement (checked first). Shell
assets (`/`, `/app.js`, `/app.css`) stay open and never embed the
token; the shell acquires it from the desktop bridge when present,
else sessionStorage, else a prompt panel, and sends it on every fetch
(including the fetch-based event streams). The token is never logged
and never returned by any API. `GET /v1/health` is the one CORS
exception: a loopback `Origin` (`http://localhost[:port]` /
`http://127.0.0.1[:port]`) is echoed as
`Access-Control-Allow-Origin` with `Vary: Origin` (no credentials);
every other route/origin gets no CORS headers.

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
the core-token gate (no `x-agentstore-core` header needed on GETs);
responses carry `Cache-Control: no-store`. The shell's "Threads on this device"
section lists title (or "(untitled)"), project folder, updated date,
and message count per thread, and shows a transcript (textContent
only) when a row is opened.

### Local tasks (CLI harness on this device)

Local Core can start a headless task with the agentstore CLI on this
machine: `node <cliDist> -p "<task>" --output stream-json [--agent
<entry>] --mode <mode>`. The CLI's own session store under
`$AGENTSTORE_HOME/sessions` remains the durable record.

- `POST /v1/tasks` `{task, agentEntry?, mode?}` (Host + core-header +
  core-token guarded like `POST /v1/pair`) → `201 {taskId, status:
  "running"}`. `task` is 1–10000 chars, `mode` is
  `plan|ask|edit|auto|restricted` (default `ask`). A blank
  `agentEntry` means the flagship default and is always allowed; an
  explicit entry (≤500 chars) must exist as a file under an allowed
  root — the task cwd subtree, `$AGENTSTORE_HOME` (sessions home
  parent), the repo `agents/flagship` / `agents/studio-interpreter`,
  or `$LOCAL_CORE_AGENT_ROOTS` — with symlinks resolved before the
  containment check, else `400 entry_not_allowed` (D-01). Errors:
  `400 validation_error`, `429 task_limit` (at most 4 running),
  `503 cli_unavailable` (CLI dist missing — build
  `packages/cli/dist` first). Execution fails closed (D-02): when
  paired, a fresh policy verdict is required — kill switch →
  `403 kill_switch_active`, revoked device → `403 device_revoked`,
  unreachable cloud with no fresh cache (or unusable policy) →
  `503 policy_expired`; an unreachable cloud with a still-fresh cache
  enforces that cached verdict. When unpaired, creation is
  `403 not_paired` unless `LOCAL_CORE_ALLOW_UNPAIRED_TASKS=1` (dev
  escape; reported as `unpairedTasksAllowed` on `/v1/status`). Pair
  and `/v1/agents` keep the ADR-0020 addendum unreachable
  fall-through — only execution is fail-closed.
- `GET /v1/tasks` → `{tasks}` (newest first; in-memory ring: running
  tasks plus the last 20 completed). `GET /v1/tasks/:id` → the record
  or `404 task_not_found`. `POST /v1/tasks/:id/stop` → `200` record
  (whole process tree killed — `taskkill /T /F` on Windows, process
  group on POSIX — SIGTERM first, SIGKILL after 2 s; already-ended
  tasks return unchanged). Records are `{id, status, exitCode, startedAt, endedAt,
  task (200 chars), agentEntry, mode, sessionId?, journalChanged?,
  eventsTruncated}` with status `running|completed|failed|
  approval_blocked|error|stopped` (CLI exit 3 → `approval_blocked`).
  A 10-minute timeout stops a task the same way.
- `GET /v1/tasks/:id/events` → SSE (`text/event-stream`, `no-store`):
  `:ok`, then buffered stdout lines replayed as `data:` frames, then
  live lines, `: heartbeat` every 15 s, stream ends when the task ends.
  Per-task buffer caps at 500 lines (oldest dropped,
  `eventsTruncated: true`); individual stdout lines cap at 64 KiB —
  longer lines are truncated with one synthesized note per task and
  the rest discarded to the newline (D-08).
- The spawned child gets a scrubbed environment only: `PATH`,
  `SystemRoot`/`windir`, `HOME`/`USERPROFILE`, `AGENTSTORE_HOME` (when
  set), `LOCALAPPDATA`. Cloud tokens from the daemon's environment are
  never inherited.
- `GET /v1/status` gains `tasks: {running}`.
- Note on `sessionId`: records carry it when the CLI's stream-json
  final line includes one. The current harness emits `sessionId` only
  in `--output json` results, so stream-json records may omit it; the
  session still lands in the shared store and shows under Threads /
  `GET /v1/sessions`.
- The shell's always-visible "New task" section posts here, streams
  output via fetch + `ReadableStream` (so the core token header is
  sent), offers Stop, and lists recent tasks with status chips. Headless
  approvals are denied unless low-risk in Auto mode (CLI policy v1);
  file changes are journaled by the CLI (`/undo` there).

### Chat sessions (harness-server on this device)

Local Core can keep up to 3 long-lived chats, each backed by its own
`node <cliDist> harness-server` child speaking newline-delimited JSON on
stdin/stdout (frozen protocol):

- In: `{cmd:"start",entry,cwd,mode,home}`, `{cmd:"task",text}`,
  `{cmd:"approve",approvalId,decision}` (`once|deny|task|project`),
  `{cmd:"stop"}`, `{cmd:"undo"}`, `{cmd:"shutdown"}` (plus
  `{cmd:"mode",mode}` / `{cmd:"agent",entry}` in the protocol). Local
  Core sends both `cmd` and the same-valued `type` discriminator. The
  harness only persists (sessionId, journal) when `home` is present, so
  Local Core always sends the sessions home (parent of the configured
  sessions dir) there. A blank entry is resolved by Local Core with the
  same flagship scan the CLI harness uses (`resolveHarnessEntry`:
  `agents/flagship/<name>/agent.ts`-style candidates upward from cwd);
  if nothing is found the blank entry is sent and the harness's
  `bad_request` error surfaces in the chat.
- Out: `{type:"started",sessionId,entry,mode,cwd}`, `{type:"line",text}`,
  `{type:"approval",approvalId,title,detail,risk,scopes[]}`,
  `{type:"result",status,sessionId,runId,steps,journal,output}`,
  `{type:"undo",result}`, `{type:"stopped"}`, `{type:"mode",mode}`,
  `{type:"error",code,message}`.

The decision the user clicked is forwarded verbatim; if the harness
answers an `unknown_scope` error it surfaces as an `error` event in the
chat. The child gets the same scrubbed environment as tasks, with
`AGENTSTORE_HOME` set to the parent of the configured sessions dir so
harness threads land in the store the Threads view reads. CLI discovery
is the tasks resolver (`$AGENTSTORE_CLI_DIST`, else repo-relative
`packages/cli/dist/cli.js`); a missing dist is `503 cli_unavailable`.

- `POST /v1/chat` `{agentEntry?, cwd?, mode?}` (Host + core-header +
  core-token guarded) → `201` record. `agentEntry` defaults to `""`
  (resolved to the flagship entry for `cwd` as described above; blank
  is always allowed — an explicit entry must pass the same allowlist
  as tasks, else `400 entry_not_allowed`), `cwd` defaults to
  `$LOCAL_CORE_TASK_CWD` / the core process cwd, `mode` defaults to
  `ask`. Errors: `400 validation_error`, `429 chat_limit` (at most 3
  retained chats), `503 cli_unavailable`, plus the fail-closed
  execution gate exactly like tasks (`403 kill_switch_active` /
  `403 device_revoked` / `503 policy_expired` / unpaired
  `403 not_paired`).
- `GET /v1/chat` → `{chats}` (newest first). `GET /v1/chat/:id` → the
  record or `404 chat_not_found`. Records are `{id, status:
  starting|ready|running|error, agentEntry, cwd, mode, sessionId,
  createdAt, lastEventAt}`; the `started` event fills in
  sessionId/entry/mode/cwd.
- `POST /v1/chat/:id/messages` `{text}` (≤10000 chars) → `202
  {accepted:true}`; while a task is in flight → `409 {code:"busy"}`
  (the shell offers stop/steer/queue client-side instead).
- `POST /v1/chat/:id/approve` `{approvalId, decision}` → `200
  {accepted:true}`. `POST /v1/chat/:id/stop` → `200` record (stops the
  run; the chat stays alive). `POST /v1/chat/:id/undo` → `200
  {accepted:true}`. `DELETE /v1/chat/:id` → `200 {closed:true}` (writes
  `shutdown`, whole-tree SIGKILL after 2 s if the child ignores it; subscribers get
  a final event, then the stream ends and the record is removed).
- `GET /v1/chat/:id/events` → SSE like tasks: `:ok`, replay of the
  per-chat buffer (≤1000 events, oldest dropped), live events, `: heartbeat`
  every 15 s, ends when the chat closes or the harness exits. Malformed
  stdout lines surface as synthesized `{type:"line",text}` events
  (sanitized and length-capped); lines over 64 KiB are truncated with
  one synthesized note per chat (D-08). An unexpected harness exit while a
  chat is starting/ready/running marks the record `error` and emits a
  synthesized `{type:"error",code:"harness_exited",message}` carrying
  the sanitized stderr tail (≤500 chars) when there is one. Errored
  chats keep their slot until closed.
- `GET /v1/status` gains `chat: {active}` and `version`.
- The shell's Chat tab is the primary surface: sidebar with open chats
  and saved threads ("Resume in chat" starts a chat with the thread's
  entry/cwd/mode and notes "Continuing saved session"), transcript with
  inline approval cards (one button per scope; the card disables while
  its decision is pending), and a composer with agent select (from
  `/v1/local-agents`, value = project path) synced to a free-text entry
  field, mode select, and Attach. Text attachments (≤64 KiB each) are
  appended to the outgoing message; other files are noted as
  "(binary, not sent)". While busy, Send is replaced by "Steer (stop +
  send)" and "Queue" (queued text auto-sends on the next result).
  Slash commands: `/help`, `/new`, `/clear`, `/mode`, `/agent`,
  `/cost`, `/doctor`, `/undo`, `/threads`. `/mode` and `/agent` update
  the composer for the next chat (there is no per-chat mode route in
  v1; the current chat keeps its mode). The page also listens for
  desktop menu actions forwarded as `window` messages
  (`{type:"agentstore-desktop", action}`): `new-chat` starts a chat,
  `focus-composer` focuses the composer, `reload` reloads the page.

### Devices on this machine (C-2 v1 registration + revocation)

Each install owns a stable Ed25519 identity in the data dir:
`device-key.pem` (PKCS8 private PEM, mode `0600` best-effort — never
logged, returned, or sent anywhere) and `device.json`
(`{deviceId?, fingerprint}`, where the fingerprint is the SHA-256
hex of the public key's SPKI encoding, printed on `/v1/status`).

- After a successful `POST /v1/pair`, and again at startup when
  already paired, the core registers itself with
  `POST {cloud}/v1/devices/register` (paired Bearer token;
  `{name, os, arch, coreVersion, publicKeyFingerprint}`; 2 s
  timeout). Re-registering the same install upserts the same cloud
  device row. Registration never blocks or un-pairs: any failure
  (identity load error, cloud down, non-2xx) is recorded and retried
  on the next pair/startup.
- `GET /v1/status` gains `device: {state, deviceId?, fingerprint?}`
  where state is `registered` | `unregistered` |
  `registration_failed`, plus `policy.deviceStatus` pass-through
  when the cloud's last policy answer carried one.
- Policy fetches send `x-agentstore-device-id` when a device id is
  known. A `deviceStatus: "revoked"` answer refuses pairing and the
  `/v1/agents` proxy with `403 {code: "device_revoked"}` (distinct
  from the cloud kill switch's `kill_switch_active`) until the
  device is registered again under a new identity or un-revoked
  cloud-side.

```powershell
pnpm --filter @agentstore/local-core test
pnpm --filter @agentstore/local-core typecheck
```
