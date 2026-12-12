# AgentStore Desktop — user guide

Plain-language guide for using AgentStore on your own Windows PC.
Commands are for Windows PowerShell 5.1. Where a fact could not be
checked in the code, this guide says so instead of guessing.

> **Honest status, up front.** Today there are three pieces:
>
> - The **Python command line tool** (`agentstore`, from PyPI package
>   `agentstore-sdk`): pairing, status checks, portal commands.
> - **Local Core**: a small helper program that stays on your machine
>   (loopback only, port 4317). It holds your paired token and serves
>   the Desktop window's pages.
> - **Desktop**: an app window that shows the Local Core pages. It
>   currently runs **from this repo's build**, not from an installer.
>   There is no packaged installer, code signing, or auto-update yet.
>
> The interactive task runner (the part that runs tasks in a project
> folder, with approvals and `/undo`) is the **TypeScript CLI from the
> repo build** (`packages/cli`), not the PyPI tool. Both programs are
> called `agentstore`, which is confusing, so this guide names which
> one each command belongs to. A chat window inside Desktop and a
> separate harness server are **coming in the current milestone**:
> backend files for them (`packages/cli/src/harness-server.ts`,
> `services/local-core/src/chat.ts`) appeared as uncommitted sibling
> work while this guide was being written, but their user-facing
> behaviour was not verified end-to-end, so this guide documents
> only the verified CLI/Desktop paths and invents no commands
> for the chat window.

## 1. Install

### 1.1 Python command line tool (from PyPI)

You need Python 3.9 or newer (the package declares `requires-python
>=3.9`; its doctor check requires 3.9+ too).

```powershell
python -m pip install agentstore-sdk
```

Check it worked:

```powershell
agentstore --version
```

If PowerShell says `agentstore` is not recognized, pip probably
installed it into Python's `Scripts` folder, which may not be on your
`PATH`. Find that folder with:

```powershell
python -c "import sysconfig; print(sysconfig.get_path('scripts'))"
```

On the machine this guide was written on, that printed
`C:\Users\DELL\AppData\Local\Programs\Python\Python311\Scripts`
(your version number will differ). Add that folder to your user
`PATH` once, then close and reopen PowerShell:

```powershell
$scripts = python -c "import sysconfig; print(sysconfig.get_path('scripts'))"
$oldPath = [Environment]::GetEnvironmentVariable("Path", "User")
[Environment]::SetEnvironmentVariable("Path", "$oldPath;$scripts", "User")
```

Verify in a **new** PowerShell window:

```powershell
agentstore --version
```

### 1.2 Node.js — needed for Desktop and the task runner

Desktop, Local Core, and the TypeScript task runner need **Node.js
22.x** on your `PATH` (the repo pins Node 22 in its `engines` field,
and Desktop requires Node ≥22).

```powershell
node --version
```

You should see a `v22.…` version. If not, install Node 22 LTS, then
open a new PowerShell window.

### 1.3 Build Desktop and Local Core from the repo

Desktop is **not** an installer build yet. It runs from the repo
checkout. From the repo root:

```powershell
pnpm install
pnpm --filter @agentstore/local-core build
pnpm --filter @agentstore/cli build
pnpm --filter @agentstore/desktop build
pnpm --filter @agentstore/desktop start
```

Notes, honestly:

- `pnpm install` is done once from the repo root.
- The CLI build is needed for the task runner (`-p` and the
  interactive session in §2.5). Without it, Local Core task starts
  fail with `503 cli_unavailable` instead of silently doing nothing.
- The Desktop README warns that pnpm may skip Electron's binary
  download. The repo root `package.json` now lists `electron` under
  `pnpm.onlyBuiltDependencies`, so a plain `pnpm install` should
  fetch it. If Desktop will not start complaining about a missing
  Electron binary, run this once from the repo root and try again:

  ```powershell
  node apps/desktop/node_modules/electron/install.js
  ```

  (This fallback is documented in `apps/desktop/README.md`; whether
  you need it depends on your pnpm setup — unverified on your PC.)

- Starting Desktop again while it is already open just focuses the
  existing window. Closing the Desktop window quits the app. If
  Desktop started Local Core itself, Local Core stops with it. If
  Local Core was already running before you opened Desktop, it
  keeps running — Desktop never stops a core it did not start.

### 1.4 Pair this machine (first time only)

1. Get a portal token from the **Developer Portal**. (Exact clicks
   depend on the portal build you use; this guide does not invent a
   click path. The token is a secret — treat it like a password.)
2. In PowerShell, put the token in an environment variable in the
   **same terminal** you will pair from. PowerShell 5.1 variables
   set with `$env:` only live in that window:

   ```powershell
   $env:AGENTSTORE_TOKEN = "paste-your-token-here"
   ```

3. Make sure Local Core is running (Desktop start above does this),
   then pair:

   ```powershell
   agentstore local pair --token-env AGENTSTORE_TOKEN
   ```

   The token is read from the environment variable, never typed as a
   command argument, and never printed back at you. Local Core stores
   it on this machine only.

4. Verify:

   ```powershell
   agentstore doctor
   agentstore local status
   ```

   What to expect:

   - `agentstore doctor` (Python tool) checks: Python version,
     cloud API reachability (`/readyz`), Local Core running, and
     whether `AGENTSTORE_TOKEN` is set. Warnings about the token or
     Local Core are shown honestly; they do not mean pairing failed.
   - `agentstore local status` prints Local Core version, `Paired:
     yes/no`, cloud address and reachability, and local agent count.
     Exit code `3` means Local Core is not running; the message
     prints the two commands to start it.

   Example of a healthy status (captured while writing this guide;
   your uptime and counts will differ):

   ```text
   Local Core: running (v0.1.0 uptime 404s)
   Paired: no
   Cloud: http://127.0.0.1:8080 (reachable)
   Local agents: 0
   ```

   `Paired: no` there was expected — that test machine had not paired.

## 2. Daily use

### 2.1 Starting a task in Desktop

In the Desktop window, find the **New task** section:

1. **Task** — type what you want done (up to 10,000 characters).
2. **Agent entry (optional)** — leave blank to use the default
   agent. Fill this only if you were given a specific agent entry
   path (up to 500 characters).
3. **Mode** — pick how much the agent may do without asking. In
   plain words, exactly as the Desktop window labels them:

   | Mode value | Desktop label | What it means |
   |---|---|---|
   | `ask` (default) | Ask before acting | The agent asks before acting; grants are enforced per action. |
   | `plan` | Plan first | Read-only planning: it can read files and look at repo history, but not change things. |
   | `edit` | Edit files automatically | It can change files inside the project folder on its own; anything else still asks. |
   | `auto` | Work on its own | Rules decide; risky actions still ask. |
   | `restricted` | Restricted | Read-only, no running commands. Used automatically for untrusted projects. |

   (Mode meanings follow ADR-0021 §3 and the CLI's own policy-v1
   summary: "plan denies, ask prompts, edit prompts unless low-risk,
   auto prompts only high-risk, restricted denies all.")

4. Click **Start task**. Output streams into the page as the task
   runs. **Stop task** stops it (the task gets a short grace period,
   then is stopped forcefully). At most 4 tasks can run at once.
   A task that sits running for 10 minutes is stopped automatically.

**Important:** tasks started from this Desktop form run **headless**
(no person at a prompt). In headless runs, approvals are **denied**
unless the action is low-risk **and** the mode is `auto`. So a task
that needs permission mid-run will end as `Approval blocked` with
nothing approved behind your back. If you need to answer approvals
yourself, use the interactive session in §2.5 instead.

File changes made by these tasks are recorded by the file journal
(§2.4). Undo also happens in the CLI, not in this page.

Recent tasks are listed under the form with a status (Running,
Completed, Failed, Approval blocked, Error, Stopped). Clicking one
reopens its output view. Very long output is shortened on this page
with a note saying so; the full record stays in the CLI session store.

### 2.2 Threads (your saved conversations)

Threads are the CLI session records saved on this device. Both the
Desktop window and the CLI read the same store (see §3.3), so a
thread you start in the CLI appears in Desktop with no extra setup.

In Desktop's **Threads on this device** section you can:

- see each thread's title (or "(untitled)"), project folder, date,
  and message count;
- click a thread to read its transcript on the page.

Honest limit at the time of writing: **the Desktop page views
threads read-only; it does not resume/continue them in the window.**
To continue a thread, use the CLI in the same project folder
(§2.5: `/resume <id-prefix>`, or `-p … --resume <id-prefix>`).
In-window chat/resume is coming in the current milestone (backend
chat work landed uncommitted during writing; its in-window
behaviour is unverified), so no command for it is documented here.

### 2.3 Approvals — what you are being asked, and what your answers mean

When an agent wants to do something that needs permission, the
interactive CLI shows the request and waits for a **full-line**
answer. You see:

- a one-line summary and the details: prompt/title, preview,
  description, risk level, what it affects (`affected_resources`),
  and which scopes are involved;
- for gated tool calls, the tool name, step, risk, labels, and a
  fingerprint (`args_sha256`) of the **exact** arguments. The exact
  arguments are bound to your approval (so what runs is exactly
  what you approved), but the raw arguments are not written into
  history — only the fields shown. If an approval prompt does not
  show you enough to judge, deny it and run the task interactively
  where you can see more, or simply do not approve.

The prompt line reads:

```text
answer: y approve once, n deny, t approve + remember for this task, p approve + remember for this project (Enter = deny)
```

Your choices:

| Answer | Meaning |
|---|---|
| `y` | **Approve once** — only this exact action, right now. |
| `t` | **Approve + remember for this task** — the same remembered rule applies for the rest of this task session. |
| `p` | **Approve + remember for this project** — saved in that project's `.agentstore/trust.json`, printed as an exact scope (the CLI shows `project scope (exact): …` before saving). |
| `n`, or just pressing **Enter**, or unknown input, or Ctrl-C / end-of-input | **Deny.** |

Why Enter denies: an empty answer, EOF, and Ctrl-C all fail closed
("denied (empty answer — Enter never approves)"). That is deliberate:
silence or an accidental Enter must never become permission.

“Remember” is always the **narrowest** rule (exact scope), never
“allow everything.” You can revoke by denying next time, editing or
deleting `.agentstore/trust.json` in that project, or removing the
device/workspace access (§3.2).

First run in a new folder: before anything runs, the CLI asks
`Trust this project? Agents here can read files in this folder
[y/N]`. Saying no (or pressing Enter) forces `restricted` mode:
read-only, approvals denied.

### 2.4 `/undo` — taking back a run's file changes, and its limits

Each interactive/headless CLI run snapshots the project folder
before and after, under your session home's `journal` folder. In
the interactive CLI:

```text
/changes    file changes from the last journaled run
/undo       undo the last journaled run (your later edits are kept)
```

Limits — all deliberate, fail-safe behaviour:

- **Your own later edits win.** Undo is hash-guarded: a file whose
  current content differs from what the run left behind is a
  conflict and is left exactly as you edited it. Undo never silently
  overwrites your work.
- **Protected files are never copied, so they cannot be restored.**
  Files like `.env`, `.env.local`, `*.pem`, `*.key`, SSH keys
  (`id_rsa…`, `id_ed25519…`, `.ssh/**`), anything with
  `credentials` in the name, `.aws/**`, `*.p12`, `*.pfx` are recorded
  by name/size/time only — content is never read or copied (see
  §3.1). If a run touched one, undo lists it as not restorable.
- **Files over 10 MB** (10 × 1024 × 1024 bytes) are hashed but not
  copied, so undo cannot restore them; they are listed unrestorable.
- **Symlinks are never followed**, and runs over safety budgets
  (more than 5,000 files or 200 MB total) abort journal capture
  before anything is written — the run itself continues, but that
  run has no journal to undo from. The CLI tells you when this happens.
- A second `/undo` of the same run is a no-op (the undo result is
  recorded). `--no-persist` also disables the journal entirely, so
  there is nothing to undo for those runs.

### 2.5 CLI parity — same work from PowerShell

There are two `agentstore` programs. Keep them straight:

- **PyPI Python tool**: `agentstore local status`, `agentstore
  local pair`, `agentstore doctor`, plus portal commands
  (`validate`, `pack`, `submit`, `status`, `preview-link`, `test`,
  `releases`, `agents`, `evals`, `playground`). This is what
  `pip install agentstore-sdk` gives you.
- **Repo TypeScript CLI** (needs the Node build from §1.3): the
  interactive session and headless tasks. Run it from the repo as:

  ```powershell
  node packages/cli/dist/cli.js --help
  node packages/cli/dist/cli.js
  node packages/cli/dist/cli.js -p "your task here"
  ```

  If you built the CLI package (`pnpm --filter @agentstore/cli
  build`), its `bin` entry is the same `agentstore` name; use
  whichever `agentstore` your `PATH` resolves, and check
  `agentstore --version` / `--help` to see which one you got.
  (The Python tool's `--help` is the short portal list in §1.4;
  the TypeScript tool's `--help` mentions the REPL, `-p`, modes,
  sessions, and the journal.)

Interactive session (in a project folder, needs a real terminal —
piped input just prints a hint and exits 2):

```powershell
node packages/cli/dist/cli.js
```

Useful in-session commands (type them at the prompt; full-screen
list is `/help`):

| Command | What it does |
|---|---|
| `/threads` | List saved sessions (newest first; `*` = current) |
| `/resume <id-prefix>` | Continue a saved session |
| `/new` | Fresh session |
| `/rename <title>` | Rename the current saved session |
| `/agent` / `/agent <entry>` | List agent candidates / use an entry for the next task |
| `/mode [plan\|ask\|edit\|auto\|restricted]` | Show or set the approval mode |
| `/changes` / `/undo` | See or undo the last run's file changes (§2.4) |
| `/cost`, `/doctor`, `/verbose [on\|off]`, `/clear` | Session cost, environment checks, full event output, clear screen |
| `/steer <task>` | Stop the current run, then start `<task>` (v1 has no in-place steering) |
| `/quit`, `/exit` | Leave (Ctrl-C at the prompt also leaves; Ctrl-C during a run stops it) |

Headless one-shot (no prompts; approvals denied unless `--mode
auto` and the action is low-risk; exit codes: 0 ok, 1 failed,
2 usage, 3 approval-blocked, 4 step budget exceeded):

```powershell
node packages/cli/dist/cli.js -p "summarize the open issues in this folder"
node packages/cli/dist/cli.js -p "summarize the open issues" --mode plan
node packages/cli/dist/cli.js -p "summarize the open issues" --output json
node packages/cli/dist/cli.js -p "continue" --resume abc123
```

Verified flags for `-p` (from `--help`): `--agent <entry>`,
`--mode plan|ask|edit|auto|restricted`,
`--output text|json|stream-json`, `--max-steps <N>`,
`--resume <id-prefix>`, `--no-persist`. `stream-json` is what
Desktop's New task form uses under the hood.

Sessions are saved automatically unless you pass `--no-persist`
(or set `AGENTSTORE_NO_PERSIST=1`). With persistence off, nothing
is saved and the journal is off too.

### 2.6 Desktop tips

- **Ctrl+Shift+O** — “New Chat” in Desktop's File menu.
- **Ctrl+L** — “Focus Composer” in Desktop's File menu.

Honest caveat: the Desktop app's menu sends these actions to the
page (`new-chat` / `focus-composer`, forwarded by the preload
bridge), but no handler was found in the served shell
(`services/local-core/src/ui.ts`) when re-checked. They are wired
in the app menu and are expected to work with the in-progress
chat window (**coming in the current milestone**; backend landed
uncommitted during writing, window behaviour unverified). Until
then, click into the Task box in New task to type.

Other tips:

- Launching Desktop again does not open a second window; it focuses
  the running one.
- “Check again” on the status panel re-reads pairing/cloud state —
  useful right after pairing from the terminal.
- The paired token is never shown on any page and never logged.
  If the page says “Not paired”, pair from PowerShell (§1.4) and
  then choose “Check again”.

## 3. Safety

### 3.1 What agents can and cannot touch

Plain-language summary of the permission vocabulary (ADR-0021):

- **Can read files in folders you choose** (`fs.read`, low risk) and
  **inspect repo history/status** (`git.read`, low).
- **Can change files in the project folder** (`fs.write`, medium)
  and **stage/commit in that repo** (`git.write`, medium) — pushing
  asks you.
- **Asks first, every time-ish:** running commands you approve
  (`shell.exec`, high; approval is bound to the exact command),
  deleting files (high; recorded in the journal), screenshots
  (high; per-use), controlling other apps (high; per app),
  starting/stopping programs it started (high).
- **Sensitive places are off-limits by default for everything:**
  credential files and folders (`.env*`, SSH keys, cloud credential
  dirs, browser profiles) are deny-by-default. At most a per-use
  approval, never a rememberable broad grant.
- Network reach is limited to local services you allow
  (`network.local`, medium, host:port allowlist). Clipboard access
  is per-use when you paste or approve.

Rules that protect you even when an agent asks nicely:

- Deny beats allow; narrower beats broader; managed policy beats both.
- Remembered approvals are the narrowest exact scope (§2.3), never
  wildcards.
- Headless/Desktop tasks cannot answer their own approvals (§2.1).
- Cloud catalog agents run in the cloud sandbox; tasks started from
  Desktop's New task form run locally through the CLI harness on
  this device. Nothing runs an agent on your machine without going
  through one of those paths.

Unknown is not the same as safe: if a prompt does not show what
will happen, treat it as a reason to deny.

### 3.2 Kill switch and device revoke — effects

- **Workspace kill switch** (owner/admin): when ON, every policy
  check denies immediately with `kill_switch_active`, and Local
  Core refuses pairing, agent lists, and task starts
  (`403 kill_switch_active`). It affects the whole workspace, not
  just your PC. Turning it off restores normal checks.
- **Device revoke**: your device identity (fingerprint shown in
  Local Core status) is refused with `403 device_revoked`. Pairing
  and the agents list stop working for that identity. Re-registering
  the *same* identity stays revoked by design — you need a new
  device identity (fresh install data, §3.4) or an un-revoke
  cloud-side. Revoke is idempotent: revoking twice is fine.
- **Policy expired/unusable**: Local Core answers
  `503 policy_expired` for new tasks until it can reach the cloud
  again. An unreachable cloud with no pairing simply falls through
  for local catalog/agent listing the same as before — but tasks
  still respect headless approval denial (§2.1).

If you think a device is compromised: revoke it, then delete its
local data (§3.4), and rotate your portal token in the portal.
(Operator-side steps: see `docs/PRODUCTION-RUNBOOK.md`.)

### 3.3 Where your data lives

| What | Where | Notes |
|---|---|---|
| Threads / session records | `~/.agentstore/sessions\` (`$AGENTSTORE_HOME\sessions` if you set `AGENTSTORE_HOME`) | JSONL files, one session per file. Shared by CLI and Desktop. |
| File journal (undo snapshots) | `~/.agentstore/journal\<runId>\` (`before.json`, `blobs\`, `after.json`, `undone.json`) | Pre-run file *copies* for undo. **Never copies secrets**: protected files (§3.1) are recorded by name/size/time only, never read. |
| CLI history | under `~/.agentstore\` | Best-effort; failures never crash a task. |
| Project trust + remembered approvals | `<project>\.agentstore\trust.json` | Per project folder. Delete it to forget trust/approvals for that folder. |
| Emulator run records (dev CLI) | `<project>\.agentstore\runs\` | From `agentstore agent dev/test` style commands. |
| Local Core pairing + device identity | `%LOCALAPPDATA%\AgentStore\local-core\` | `config.json` holds the paired token (written atomically, `0600` best-effort on Windows). `device-key.pem` is the private device key — never sent anywhere, never logged. `device.json` holds device id + public fingerprint. Override with `LOCAL_CORE_DATA_DIR`. |
| Local agent projects Local Core scans | `./agents` by default (`LOCAL_CORE_AGENTS_DIRS`, `;`-separated on Windows) | Discovery only; Local Core reads the session store, never writes to it. |

The journal “never copies secrets” is a code guarantee, not a
setting: protected patterns (`.env`, `.env.*`, `*.pem`, `*.key`,
`id_rsa*`, `id_ed25519*`, `.ssh/**`, `*credentials*`, `.aws/**`,
`*.p12`, `*.pfx`) are skipped during scan, matching any path
segment, case-insensitively.

### 3.4 Uninstall / cleanup

Do these in order. Nothing below touches your project source files
except the per-project trust file noted at the end.

1. **Revoke the device** (if you have portal/workspace access to do
   so), so the cloud stops trusting this install. If you cannot,
   deleting the local identity below still removes this machine's
   key; ask an owner/admin to revoke cloud-side.
2. **Stop Desktop and Local Core** (close the Desktop window; if a
   standalone Local Core you started yourself is still running,
   stop its terminal with Ctrl-C).
3. **Remove the Python tool:**

   ```powershell
   python -m pip uninstall agentstore-sdk
   ```

4. **Delete local data** (PowerShell):

   ```powershell
   Remove-Item -Recurse -Force "$HOME\.agentstore"
   Remove-Item -Recurse -Force "$env:LOCALAPPDATA\AgentStore\local-core"
   ```

   If you set `AGENTSTORE_HOME` to somewhere else, delete that
   folder instead of (or in addition to) `$HOME\.agentstore`.
   The Local Core folder above contains the paired-token config
   and device key; deleting it un-pairs this machine.

5. **Optional:** in each project you trusted, delete
   `<project>\.agentstore\trust.json` to forget remembered
   approvals for that folder. Leave the folder if other tooling
   there matters to you.

6. Repo checkout (if you built from source): delete your clone when
   ready. `pnpm install` artifacts (`node_modules`, build output)
   live inside it.

After cleanup, `agentstore` commands are gone (Python tool) and a
fresh pair requires a new token and, if the old device identity was
revoked cloud-side, Local Core will register a new device identity
on next pair/startup.
