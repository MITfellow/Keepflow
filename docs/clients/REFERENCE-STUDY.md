# Reference study — leading agent clients (public documentation)

- **Date / access date for all web sources:** 2026-12-11
- **Scope:** Publicly documented behaviour only. Original synthesis for AgentStore; no competitor code, wording, icons, layouts or branding copied.
- **Products studied:** Claude Code CLI + Claude desktop/Code tab, Codex CLI + ChatGPT/Codex desktop app, Nous Hermes Agent (CLI/TUI/Desktop), GitHub Copilot CLI. Cursor Agent: **not cited** — see Limitations.
- **Evidence rule:** A claim in an *Expectation* cell is **Verified** only if its source ID below was fetched successfully on 2026-12-11. *Match / Differ / Why* are AgentStore design decisions (proposals), not competitor claims. Anything else is labelled **Inferred** or **Unknown** in-line.
- **AgentStore advantages woven in (design intent, not competitor facts):** marketplace-installed pinned agents; permission-first trust — hash-bound approvals (ADR-0015) and host-held secret handles, never sandbox values (ADR-0014); cloud-or-device location choice; teams / multi-agent; publisher ecosystem; Local Core egress-ledger concept.

Source IDs are defined in [Sources](#sources). Example: `[C-SES]` = Claude Code “Manage sessions” page.

---

## 1. First-run / install (single binary, auth)

| Expectation (verified) | Match | Differ | Why |
|---|---|---|---|
| One install command, then run in terminal; version check (`--version` / `doctor`) [C-QS][C-SET] | Single `agentstore` launcher, `--version` + `doctor` diagnostics before first session | Also offer signed desktop bundle that installs the same launcher | Users expect “install once, type one word” [C-QS][X-CLI][H-INST] |
| Native install auto-updates in background; Homebrew/WinGet do not [C-SET][C-QS] | Native installer with background update + visible channel | — | Matches Claude native behaviour directly [C-SET] |
| First launch prompts browser sign-in; API-key env can skip prompt [C-QS][C-SET] | Browser sign-in on first run; API-key env for automation | Default must be **no key in repo config**; keys only via host-held handles (ADR-0014) | Avoids the “key approved in prompt, stored on disk” pattern [C-QS] |
| Codex: install via standalone installer / npm / Homebrew, first run = sign-in prompt [X-CLI] | Same three channels | — | [X-CLI] |
| Hermes: desktop package **or** source installer (`install.sh` / `install.ps1`); source installer clones, bootstraps pinned Python/Node/tools, may build desktop; `hermes setup --portal` / `hermes model` configure provider [H-INST] | One-command setup wizard | **Differ:** do not clone-and-build a Python/Node toolchain on first run for the standard path; ship prebuilt, pinned bundle | Hermes install is heavier and more failure-prone than Claude/Codex native installs [H-INST vs C-SET] |
| Copilot CLI: npm (Node ≥22) / WinGet / Homebrew / install script / direct executable download; `/login` GitHub or Microsoft Entra, or token env vars [G-INST] | npm + OS package channels | Native binary preferred over Node-runtime install | Claude setup notes its npm package downloads a native binary that does not invoke Node at runtime [C-SET]; Copilot requires Node 22 [G-INST] |

## 2. Interactive session model (resume / fork / compact / context)

| Expectation | Match | Differ | Why |
|---|---|---|---|
| Sessions saved continuously to local transcripts; resume by picker, name, ID, most-recent (`--continue`/`-c`), in-session `/resume` [C-SES] | Resume picker + `--continue` + resume-by-name/ID | Show restored permission mode explicitly on resume | Claude restores model/permission-mode with complex exceptions [C-SES] — surface it instead of surprising the user |
| Branch/fork: `/branch`, `--fork-session` creates a copy with own ID, original intact [C-SES] | `/fork` (branch) with new session ID, original preserved | Fork must **not** silently carry session-scoped “allow” grants into a new process | Claude notes in-process branch carries grants, `--fork-session` process does not [C-SES] |
| `/clear` = fresh context, previous session resumable; `/compact [instructions]` = summarise; `/context` = show consumption [C-SES][G-CON] | `/clear`, `/compact`, `/context` with same meanings | Compact preview before applying (what will be summarised/kept) | Claude/Hermes compact; Copilot auto-compacts near limit [C-SES][H-CLI][G-CON] |
| Codex: `codex resume` reopens a recent chat; search across local chats [X-CLI] | Same | — | [X-CLI] |
| Hermes: `-c`/`--resume` by ID/title/latest, workspace-scoped; SQLite session store; auto-compression preserves first/last turns [H-CLI] | Same resume vocabulary | Session storage must be tenant-scoped (AgentStore multi-user/teams) | Hermes resumes from a single-user SQLite store [H-CLI] |
| Copilot: auto-compaction + manual `/compact`, `/context` breakdown [G-CON] | Same | Resume UX details **Unknown** from fetched Copilot pages beyond approvals restored on resume [G-CON] | Do not invent a Copilot resume picker |

## 3. Modes & permissions / approvals (allowlists, plan mode, keystrokes, rule scoping)

| Expectation | Match | Differ | Why |
|---|---|---|---|
| Tiered modes: Manual/default prompts for edits/shell/network; `acceptEdits`; `plan` (read/explore, propose plan); `auto` (classifier); `bypassPermissions` [C-PERM][C-DESK] | Manual / Accept-edits / Plan / Auto-review modes, same names in CLI and desktop | **No bypass mode that skips host enforcement.** “Always-approve” still passes ADR-0015 hash-bound approval + deny rules | Claude’s bypass skips prompts including protected paths [C-PERM]; AgentStore invariant is deny-by-default |
| Deny > Ask > Allow precedence; “don’t ask again” saves a scoped rule (repo/command/domain) [C-PERM] | Same precedence, same scoping idea | Saved rules are **hash-bound to exact tool+args** (ADR-0015), revocable in an approvals centre; never a bare command-prefix blanket | Claude warns a saved `rm` approval can allow any `rm` later [G-CON]; Copilot has the same warning shape [G-CON] |
| Plan mode is a mode, not a prompt trick: Claude `plan`, Copilot `plan` (Shift+Tab), Codex read-only sandbox as “chat/plan without changes” [C-PERM][G-CON][X-SEC] | Dedicated Plan mode, Shift+Tab-cycleable, plan must be approved before edits | Plan approval binds to the plan text hash; editing the plan voids approval | Prevents plan-switch spoofing |
| Codex: sandbox (what it *can* do) and approval policy (when it *asks*) are separate controls; `workspace-write`+`on-request` default; `/permissions` in CLI, selector under composer in app/IDE [X-SEC][X-PERM] | Keep sandbox ≠ approval visibly separate in UI | — | [X-SEC][X-PERM] |
| Codex auto-review: eligible approvals routed to a reviewer agent; reviewer does not expand sandbox [X-PERM][X-SEC] | Optional auto-review reviewer | Auto-review result + rationale logged, user can override to manual per run | [X-SEC] states auto-review adds model calls/usage — surface that cost |
| Hermes: `smart` (aux LLM) / `manual` / `off` (=`--yolo`), timeout fail-closed, hardline blocklist that even YOLO cannot override, user deny globs, once/session/always choices [H-SEC] | Manual/assisted modes, fail-closed timeout, **hardline floor** (root wipes, fork bombs, disk format) that no mode overrides | Assisted mode is opt-in and never for destructive classes | Hermes hardline floor is a strong pattern [H-SEC]; Claude protected paths are similar in spirit [C-PERM] |
| Keystrokes: Shift+Tab cycles modes [C-QS][C-INT][G-CON]; Esc interrupts / declines on permission prompt [C-INT][C-PERM]; Tab adds a comment to Yes/No [C-PERM]; typed correction while working queues/steers [C-INT][H-CLI] | Same keystroke contract: Shift+Tab mode, Esc interrupt/decline, Tab comment, Enter-while-busy = queue, Ctrl+Enter = send now | Show the mode the keypress landed on (announce in status line) | Claude accessibility page notes mode-change announcements are a gap for some paths [C-A11Y] |
| Rule scoping: Claude path patterns anchor differently by settings source [C-PERM]; Copilot saved approvals scoped to repo-root-or-workdir in `permissions-config.json`, URL approvals global in settings [G-ALLOW]; Hermes approvers scoping in shared chats [H-SEC] | Scopes: once / this session / this repo / this workspace, shown at approval time | Team-shared rules require org admin; a user’s saved rule never widen silently to a team | [C-PERM][G-ALLOW][H-SEC] |
| Copilot: `--allow-tool`/`--deny-tool` patterns `Kind(arg)`, deny always wins, `--available-tools` removes tools from model choice entirely [G-ALLOW] | Two layers: available-tools (model cannot see) vs allow/deny (prompt bypass) | — | [G-ALLOW] |

## 4. Diffs / review / undo / checkpoints

| Expectation | Match | Differ | Why |
|---|---|---|---|
| Inline diffs in TUI/IDE/desktop; review before commit [C-OV][X-CLI][X-REV] | Diff view in CLI, editor and desktop, per-file + per-hunk accept/revert | — | [X-REV] review pane: staged/unstaged/commit/branch/last-turn scopes, stage/revert per hunk |
| Desktop diff: comment on specific lines, submit batch, agent revises and shows new diff [C-DESK] | Line comments that go back to the agent as structured feedback | Comments are stored as review artefacts, not lost chat text | [C-DESK][X-REV] both have line-anchored feedback |
| Dedicated review without modifying tree: Codex `/review` reports prioritised findings [X-CLI][X-REV]; Claude `/code-review` [C-DESK] | Read-only review mode (separate subagent/thread) | Review findings carry file:line + evidence links | [X-REV] |
| Checkpoints/rewind: Claude `/rewind` (Esc Esc) restores code only / conversation only / both / summarise; snapshots per prompt, 100 kept [C-CHK] | Checkpoint per turn; restore code/conversation independently | **Preserve user hand-edits by default** (Hermes pattern below) | Claude warns restore can discard later user edits to touched files [C-CHK] |
| Hermes checkpoints are **opt-in** (shadow git store, cost noted): `/rollback <N>` preserves hand-edits via agent-write ledger, `--all` forces full restore, `/rollback diff` previews, pre-rollback snapshot enables undo-the-undo [H-CHK] | Opt-in checkpoints with size cap + prune/`status` commands | Default **on** for marketplace agents with write permissions, off for read-only agents | Hermes made it opt-in because storage is non-trivial [H-CHK]; AgentStore writes are permission-gated, so checkpointing the writes we approved is cheaper to justify |
| `/undo` semantics differ: Claude `/rewind` can restore code; Hermes `/undo` rewinds conversation only and *names* files changed, pointing to `/rollback` [C-CHK][H-CHK] | Two distinct verbs: undo-turn (conversation) vs rollback (files) | Never let “undo” silently touch files | [H-CHK] |
| Codex desktop review pane reflects whole repo state (not just agent edits); inline comments, stage/revert [X-REV] | Same repo-wide diff scope | Agent-authored changes tagged by provenance (which installed agent, which run) | Multi-agent marketplaces need provenance Claude/Codex single-agent diffs lack |

## 5. Subagents / background tasks

| Expectation | Match | Differ | Why |
|---|---|---|---|
| Subagent = own context window, returns summary only; foreground blocks, background runs concurrently and surfaces its permission prompts in main session [C-SUB] | Foreground + background subagents, summary-only return | Child inherits **attenuated** permissions only (child ⊆ parent ∩ requested), pinned agent version | Claude subagents inherit parent permission rules [C-SUB]; installed marketplace agents must be pinned, not “latest” |
| Codex: parallel subagent threads visible in app/CLI/IDE, steer/stop/close from main thread, inherit sandbox+permission mode of parent [X-SUB] | Same visibility + steer/stop | Stop one child without stopping siblings | [X-SUB][H-DEL] |
| Hermes: background handle returned immediately, result posted back as new message; approvals from background children asked in parent chat, refused explicitly if no approval channel; `/agents` live roster with steer/stop, per-branch cost rollups [H-DEL] | Background delegation with durable completion delivery | No-approval-channel ⇒ deny, never “pending forever” | [H-DEL] |
| Background shell tasks: Ctrl+B backgrounds, output to file, retrievable, cleaned up on exit (Claude) [C-INT]; Hermes `/bg` separate session, bell on complete [H-CLI] | Background tasks with IDs, log tail, stop, completion notice | Background tasks survive terminal close only if session is backgrounded (explicit) | [C-INT][H-CLI] |
| Copilot custom agents delegate as subagents; agent file restricts tools [G-CON] | Custom-agent definitions with tool restrictions | Marketplace agents declare tools in manifest; host enforces, agent cannot self-grant | [G-CON] + ADR-0015/0014 |

## 6. Cost / usage visibility & caps

| Expectation | Match | Differ | Why |
|---|---|---|---|
| `/usage`: session tokens, per-model breakdown, estimated cost at list price, plan bars for subscribers [C-COST] | `/usage` with per-model + per-agent breakdown | Label estimates as estimates; show pricing source | Claude notes figures are locally computed estimates [C-COST] |
| Live token count beside spinner; context % in status line / desktop usage ring [C-COST][C-DESK][H-CLI] | Always-visible context % + session cost in status line | — | [H-CLI] status bar: model, ctx used/max, cost (`n/a` unknown), compression count, bg count |
| Attribution: usage split by skills/subagents/plugins/MCP servers, recommendations to trim [C-COST] | Attribution by installed agent + tool server + subagent | Recommendations must not auto-apply without approval | Claude `/usage` “fix” shortcut exists [C-COST]; AgentStore differs: suggest, don’t auto-apply |
| Caps: Claude `--max-budget-usd` stops run/background work [C-HEAD]; org spend limits + usage credits [C-COST] | Per-session budget cap + per-agent/person/team caps, fail-closed at cap | Cap is a **host** budget (ADR-style), agent cannot raise it | [C-HEAD][C-COST] |
| Codex headless JSON events include `usage` token counts per turn [X-NON] | Machine-readable usage in headless JSONL | — | Caps for Codex: **Unknown** from fetched pages |
| Hermes: delegation to cheaper model is the stated cost strategy (frontier planner, inexpensive workers) [H-DEL]; MCP per-server `spend_limit` prompts/refuses over budget [H-MCP] | Per-agent model routing + per-tool spend limits | — | [H-DEL][H-MCP] |
| Copilot: credits consumed per interaction based on tokens/model [G-CON] | Show credits/cost before expensive actions (large context, high reasoning) | Warn when a choice (1M context, deep reasoning) multiplies cost | Copilot docs warn larger context/reasoning consumes more credits [G-CON] |

## 7. Slash commands & extensibility (hooks / MCP / custom commands / skills)

| Expectation | Match | Differ | Why |
|---|---|---|---|
| `/` opens command menu (built-ins + skills + plugins + MCP prompts), filterable, Tab completes; mid-prompt `/cmd` completion [C-INT] | Same `/` menu behaviour in CLI/TUI/desktop/editor | — | [C-INT][H-CLI] Hermes: `/` autocomplete dropdown, skills auto-register as slash commands |
| Custom commands: Claude custom commands/skills load in `-p` mode when prompt starts with `/skill-name` [C-HEAD]; Hermes `quick_commands` (exec or alias, no LLM call) [H-CLI] | User quick commands: exec + alias types, no model turn for exec | Exec quick-commands still pass approval/deny rules | Hermes `!` shell mode: approvals still apply, “not a security bypass” [H-CLI] |
| Skills: Claude skills package repeatable workflows [C-OV]; Codex skills: `SKILL.md` + scripts/references, progressive disclosure (metadata → load on choice → references on demand), global vs repo `.agents/skills` [X-CUST] | Skills with progressive disclosure | Marketplace **agents** are the distribution unit; skills are agent-scoped, permission-declared | Codex: “skills remain authoring format; plugins are installable distribution unit” [X-CUST] — AgentStore inverts: agent is the unit |
| MCP: Claude MCP servers work across surfaces [C-OV]; Codex MCP for external tools/data [X-CUST]; Hermes stdio+HTTP, tool discovery at startup, per-server include/exclude filtering, OAuth, lazy start [H-MCP] | MCP support, per-server tool filtering at enable time | MCP tools are **capability-gated by the installed agent’s manifest**; host-held credentials (ADR-0014), `${VAR}` refs never raw secrets in config | Hermes tool-selection checklist at `mcp add` [H-MCP] is the UX to match |
| Hooks: Codex lifecycle hooks (`PreToolUse`, `PermissionRequest`, `PostToolUse`, `SessionStart/End`, compact…) must be reviewed/trusted, trust bound to hook **hash**, changed hooks re-review [X-HOOK] | Hooks with hash-bound trust + `/hooks` review UI | Hook output context capped/spilled; hooks cannot approve their own tool call | [X-HOOK] — aligns with ADR-0015 hash-binding |
| Project guidance files: Claude `CLAUDE.md` (also reads `AGENTS.md`) [C-OV]; Codex `AGENTS.md` global+repo, closest wins [X-CUST]; Copilot custom instructions combine [G-CON]; Hermes project context files chain [H-DEL] | Read `AGENTS.md` first, then product-specific files if present | Guidance files are **data, not permissions** — they shape attempts, host rules decide | Claude permissions page: instructions in CLAUDE.md “don’t change these rules” [C-PERM] |
| Copilot extensibility list: custom instructions, MCP, custom agents, hooks, skills, memory [G-CON] | All six, each permission-scoped | Memory writes gated (approve pending writes) | Hermes memory/skill write-approval gates exist in slash reference via search results — **Inferred** from [H-CLI] skill/memory commands table in fetched CLI page |

## 8. Headless / scripting / CI / output schemas

| Expectation | Match | Differ | Why |
|---|---|---|---|
| `-p`/`--print` one-shot run, exit code 0/non-zero, stdin piping [C-HEAD][G-PROG] | One-shot mode with documented exit codes | — | [C-HEAD] |
| Structured output: Claude `--output-format text\|json\|stream-json`, `--json-schema` → `structured_output`, usage+cost in JSON payload [C-HEAD] | `text` / `json` / `stream-json` + JSON Schema output | Schema validation failure = non-zero exit + machine-readable error, no partial silent success | Claude notes missing `structured_output` when run declines [C-HEAD] |
| Codex `exec`: progress to stderr, final message to stdout, `--json` JSONL events (thread/turn/item, usage), `--output-schema` + `-o` file, `--ephemeral`, `exec resume` [X-NON] | Same shape: stderr progress, stdout result, JSONL events, schema file, last-message file | — | [X-NON] |
| Copilot programmatic: `-p`, pipe prompt, `-s` silent clean text, `--no-ask-user`, explicit `--model`, minimal `--allow-tool` [G-PROG] | Silent mode + no-ask-user flag | JSON/schema output for Copilot: **Unknown** from fetched pages | [G-PROG] |
| Hermes: `chat -q` / `-z` one-shot, `--query-file` (verbatim, no shell interpretation), worktree `list --json` [H-CLI]; delegation `output_schema` validated by parent with one correction turn, raw text kept on miss [H-DEL] | One-shot + query-file + `--json` audit commands | Subagent schema miss keeps work, flags `schema_valid:false` (Hermes pattern) | [H-DEL] |
| Unattended permissions: Claude `--permission-prompts none` denies-not-waits [C-HEAD]; Codex exec defaults read-only sandbox, explicit `--sandbox` [X-NON]; Hermes cron/single-query/unattended modes default `deny` [H-SEC] | Unattended ⇒ deny unless pre-approved rules match | Never wait indefinitely for a prompt nobody can answer | [C-HEAD][X-NON][H-SEC] |
| Bare/minimal startup for scripts: Claude `--bare` skips auto-discovery of hooks/skills/MCP/memory [C-HEAD] | `--bare` (or `--no-discovery`) for CI | Bare mode must still load host permission rules | [C-HEAD] |

## 9. Editor integration

| Expectation | Match | Differ | Why |
|---|---|---|---|
| VS Code extension: chat panel beside files, sees open file/selection by default (opt-out), inline diffs, plan review, checkpoint rewind, shares CLI history/login/MCP/settings [C-VS][C-SES] | VS Code-family extension, shared session store with CLI | Selection/open-file context must respect Read-deny rules | Claude: Read deny applies to IDE-shared selection/open-file context [C-PERM] |
| Codex IDE: open files/selection/recent chats into composer, review summary+focused diff beside code, Git checkpoints before/after [X-IDE] | Same | — | [X-IDE] |
| JetBrains: plugin requires CLI installed separately, interactive diff + selection sharing [C-OV] | JetBrains via ACP/CLI bridge | **Unknown** which protocol JetBrains uses from fetched pages — do not claim ACP for JetBrains | [C-OV] |
| ACP (Agent Client Protocol): Copilot CLI usable via ACP in third-party tools/IDEs [G-CON]; Hermes editor (ACP) surfaces exist but `/rollback` not run there [H-CHK] | Support ACP **or** native extension; publish capability matrix | ACP clients get reduced surface (no rollback/checkpoints unless implemented) — say so in-product | [G-CON][H-CHK] |
| Terminal-in-editor pitfalls: `/terminal-setup` fixes Shift+Enter, GPU garble, macOS Option-as-Meta in VS Code/Cursor/Zed terminals [C-TERM][H-TUI] | Ship a terminal-setup command | — | [C-TERM] |

## 10. Desktop app patterns (threads sidebar, composer, approvals, tray, notifications)

| Expectation | Match | Differ | Why |
|---|---|---|---|
| Sessions sidebar: list, parallel sessions, split view / own window, archive (Claude Code tab) [C-DESK]; Hermes rail: pinned chats not duplicated under agents, chats nested under agents, grouped by machine [H-DESK]; Codex app: “keep every chat in view”, projects, parallel work [X-APP] | Threads sidebar with pinned / by-project / by-agent grouping, parallel sessions | Group by **installed agent** as first-class axis (marketplace) | [C-DESK][H-DESK] |
| Composer row under prompt: environment (local/cloud/SSH), project folder, permission mode, model — choosable *before* first message [C-DESK] | Pre-send selectors: location (**cloud-or-device** — AgentStore advantage), folder/workspace, mode, model/agent | Location choice is explicit and sticky per thread; changing location mid-thread requires reconfirm | Claude desktop environment selector [C-DESK]; Codex desktop “choose where to work” [X-APP] |
| Composer while busy: type correction without stopping (Claude) [C-DESK]; Hermes queue/steer above composer, subagents frame above composer with Steer/Stop [H-DESK][H-DEL]; Codex toggle Chat/Work above composer, New chat + Quick chat [X-APP] | Busy-composer: queue, steer-at-boundary, stop; live subagents/tasks frame above composer | — | [C-DESK][H-DESK] |
| Approvals in desktop: permission cards inline; Codex auto-review items with status/risk in desktop app [C-DESK][X-SEC] | Inline approval cards **plus** a unified Approvals centre (all threads, all agents, pending/answered/expired) | **Differ:** no fetched product documents a cross-thread approvals inbox — building one is AgentStore-original, justified by multi-agent/team use | Approvals centre: **Unknown** in competitors from fetched pages |
| Panes: chat/diff/browser/terminal/files side-by-side, pop-out pane to own window (Claude) [C-DESK]; Hermes tabs/windows/panes, Simple vs Advanced interface mode [H-DESK] | Arrangeable panes + split sessions | Simple mode default for novices; Advanced reveals terminal/diff/tool detail | [H-DESK] Simple mode hides statusbar/terminal/review panes |
| Tray: Hermes “Minimize to tray” hides window, sessions keep running, tray menu restores/quits [H-DESK] | Minimize-to-tray + trayquick-launcher (new thread, approvals count) | Tray shows pending-approval count | Claude/Codex tray: **Unknown** from fetched pages |
| Notifications: terminal bell/desktop notification when waiting/finished (Claude terminal-config) [C-TERM][C-A11Y]; Hermes bell on background complete [H-CLI] | Bell + OS notification when approval needed or run finishes, configurable channel | OS-notification specifics per desktop app: **Unknown** from fetched pages | [C-TERM] |

## 11. Distribution / update channels

| Expectation | Match | Differ | Why |
|---|---|---|---|
| Claude: native installer (auto-update, `latest`/`stable` channels, `minimumVersion` pin, `DISABLE_AUTOUPDATER`), Homebrew stable/~1-week-behind vs `@latest`, WinGet manual, signed apt/dnf/apk repos, npm installs native binary [C-SET] | Native + Homebrew + WinGet + signed Linux repos + npm, two channels (stable/latest) | Signed-manifest verification documented for users | [C-SET] binary integrity section |
| Codex: standalone installer, npm, Homebrew; update = rerun installer [X-CLI] | Same installer-rerun update path | `update` subcommand with check-only mode (Hermes pattern) | [X-CLI][H-UPD] |
| Hermes: update owner depends on install type — source=`hermes update` (stable releases, `--set-channel main`), MSIX/Store/macOS/Linux bundles via their updaters, Docker pull+recreate, Termux `pkg upgrade`; bundled desktop pre-stages updates in background, “Restart to update”, never self-restarts; update receipts + fleet version check [H-UPD] | Per-channel updater, pre-stage + explicit restart-to-apply, update receipt log | **Never auto-restart a running agent mid-task**; drain/pause gateways first | [H-UPD] gateway drain/pause behaviour |
| Copilot: WinGet / Homebrew / npm / install script / GitHub release executables; prerelease variants (`@prerelease`, `.Prerelease`) [G-INST] | Stable + prerelease channels | — | [G-INST] |
| Desktop bundles update app+runtime together, user data outside package [H-UPD] | Same separation | Agent packages (marketplace) update **independently** of client; pinned versions never auto-upgrade | FABLE invariant: published versions immutable |

## 12. Accessibility / terminal robustness (resize, tmux/SSH, screen-reader, NO_COLOR)

| Expectation | Match | Differ | Why |
|---|---|---|---|
| Screen-reader mode: linear plain text, no box-drawing/redraws, labelled lines (`you:`/`claude:`/`tool:`…), numbered menus, diffs as +/- lines, bell when attention needed, opt-in via flag/env/setting, project settings cannot enable it [C-A11Y] | Dedicated screen-reader mode with same properties | Auto-detect is a known Claude limitation (mode is opt-in only) [C-A11Y] — AgentStore: offer at first-run if AT detected (**Inferred** feasibility, unverified) | [C-A11Y] is the current gold standard in fetched set |
| Reduced motion / magnifier / colour themes: `prefersReducedMotion`, `CLAUDE_CODE_ACCESSIBILITY` visible cursor, daltonized (colourblind) themes [C-A11Y][C-TERM] | Reduced-motion setting, visible-cursor mode, colourblind-safe themes | — | [C-A11Y] |
| Resize: Hermes modern CLI prints scrollback rows that “never depend on terminal width, so resizing can’t garble earlier output”; transcript redraws after resize; answer wrap modes [H-CLI] | Resize-safe rendering: printed output immutable, live regions redraw | — | [H-CLI] |
| tmux: Shift+Enter + notifications need `allow-passthrough`, `focus-events`, extended-keys config; Ctrl+B backgrounds (twice in tmux) [C-TERM][C-INT]; Hermes mouse-tracking presets incl. `wheel` recommended inside tmux [H-TUI] | Documented tmux config + `/terminal-setup` that writes/checks it | Setup detects tmux and prints required lines instead of failing silently | [C-TERM] |
| SSH/remote: Claude desktop SSH sessions, environment-held folders [C-DESK]; Hermes gateway-owned sessions survive terminal/SSH drop — closing terminal detaches, work continues, reconnect reattaches [H-CLI][H-TUI]; Codex remote TUI over `ws://127.0.0.1` appeared in search results only — **not fetched, do not cite** | Disconnect ≠ cancel: backgrounded/gateway sessions keep running, reattach on reconnect | Headless/SSH auth flows (device code, paste-back URL) where no browser exists | Hermes MCP OAuth cards over SSH tell user how to reach callback/paste URL [H-MCP] |
| VS Code integrated terminal works with screen reader without CLI screen-reader mode (Claude ≥2.1.236) [C-A11Y] | Editor panel AT support independent of terminal mode | — | [C-A11Y] |
| `NO_COLOR`: **No verified source** in fetched set mentions `NO_COLOR` honouring. Claude terminal-config documents themes incl. `dark-ansi`/`light-ansi` presets [C-TERM] | **Differ (proposal):** honour `NO_COLOR` + `--color never` in headless/plain modes | Standard convention; label as AgentStore decision, not competitor-verified | Unknown for all studied products from fetched pages |

---

## Cross-cutting AgentStore positions (summary)

| Theme | Position | Basis |
|---|---|---|
| Trust model | Hash-bound approvals (ADR-0015) + host-held secret handles (ADR-0014) for every installed agent, tool and MCP server | Stronger than prompt-time “Yes, don’t ask again” rules [C-PERM][G-CON] |
| Marketplace | Install = pin an immutable published agent version; updates are explicit, never silent “latest” at call time | Differs from single-vendor agent clients [C-OV][X-CLI] |
| Location | Thread starts with explicit cloud-or-device (or SSH) location [C-DESK][X-APP] | [C-DESK][H-DESK] machines |
| Teams / multi-agent | Approvals centre, per-agent attribution, org-managed modes/rules | Claude org controls exist [C-PERM]; cross-thread inbox is AgentStore-original (**Unknown** in fetched competitor docs) |
| Egress | Local Core egress ledger: every outbound destination logged per run/agent | Hermes has an egress-proxy concept in CLI command lists (search only — **not fetched, not cited**); ledger is AgentStore-original |

## Limitations / unresolved

- **Cursor Agent — no verified source.** Fetched `cursor.com/docs/cli`, `cursor.com/docs/cli/using`, `cursor.com/docs/cli/headless`, `cursor.com/docs/cli/reference/permissions` and `docs.cursor.com/en/cli/reference/configuration` on 2026-12-11 all returned **Grok Build** documentation content, not Cursor Agent documentation. Those URLs are therefore **not cited** anywhere above, and no Cursor behaviour is claimed. Re-check when Cursor docs are reachable under their own content.
- **Codex `/codex/cli/features`:** fetched URL returned the Codex CLI overview content (duplicate of `[X-CLI]`); not cited as a separate source.
- **`NO_COLOR`:** no fetched page documents support; treated as Unknown for competitors, proposal for AgentStore (§12).
- **Desktop tray / quick launcher / OS notifications:** verified only for Hermes tray [H-DESK] and Claude terminal bell/desktop notification outside the desktop app [C-TERM]. Claude/Codex desktop tray and OS-notification behaviour: **Unknown**.
- **Approvals centre (cross-thread inbox):** not documented in fetched Claude/Codex/Hermes/Copilot pages; inline cards and auto-review items are documented [C-DESK][X-SEC]. AgentStore approvals centre is an original addition.
- **Copilot session resume/fork UX and JSON-schema headless output:** thin/undocumented in fetched pages [G-CON][G-PROG]; not invented.
- **Codex cost caps and desktop tray:** **Unknown** from fetched pages.
- **JetBrains protocol, Codex remote-TUI (`--remote`) details:** appeared only in search snippets or navigation, not in fetched page bodies used here; not cited.
- All Match/Differ cells are design proposals for AgentStore, to be validated against owner brief (F) and ADRs before implementation. This study does not claim any studied product is recommended or endorsed.

## Sources

All accessed 2026-12-11. Only pages successfully fetched with `webfetch` are listed.

### Claude Code

| ID | URL | Supported |
|---|---|---|
| C-OV | https://code.claude.com/docs/en/overview | Surfaces (terminal/IDE/desktop/web), native/Homebrew/WinGet install, first-use login, MCP/skills/hooks, parallel agents, scripting/CI |
| C-QS | https://code.claude.com/docs/en/quickstart | Install + browser login / API-key env, first session, Shift+Tab modes, `-p`/`-c`/`-r` shell commands |
| C-SET | https://code.claude.com/docs/en/setup | System requirements, auto-update + `latest`/`stable` channels, `minimumVersion`, signed Linux repos, npm native binary, signed manifest verification, uninstall |
| C-SES | https://code.claude.com/docs/en/sessions | Resume/continue/picker/naming, branch/fork semantics, `/clear`/`/compact`/`/context`, transcript storage, restored state on resume |
| C-PERM | https://code.claude.com/docs/en/permissions | Allow/ask/deny precedence, saved-rule scope, permission modes incl. plan/bypass, path-pattern anchoring, Tab-to-comment, protected-path warnings |
| C-SUB | https://code.claude.com/docs/en/sub-agents | Subagent own-context/summary return, foreground/background, tool restrictions, permission-mode inheritance, custom agent files/scopes |
| C-DESK | https://code.claude.com/docs/en/desktop | Code tab: sessions sidebar/parallel/split, pre-send environment+folder+mode+model selectors, busy-composer correction, diff line comments, panes, usage ring |
| C-HEAD | https://code.claude.com/docs/en/headless | `-p` runs, exit codes, `--bare`, stdin piping, `--output-format` json/stream-json + `--json-schema`, `--allowedTools`, `--permission-prompts none`, `--max-budget-usd` |
| C-CHK | https://code.claude.com/docs/en/checkpointing | `/rewind` restore code/conversation/summarise options, per-prompt checkpoints, limitations (Bash/subagent edits, external edits) |
| C-COST | https://code.claude.com/docs/en/costs | `/usage` session/plan breakdown + attribution, spend limits/usage credits, live token count, screen-reader-mode note for spinner count |
| C-INT | https://code.claude.com/docs/en/interactive-mode | Keybindings (Shift+Tab, Esc, Ctrl+B background incl. tmux double-press, Ctrl+L redraw), `/` menu + mid-prompt completion, queue-while-working, `!` shell mode, background tasks |
| C-A11Y | https://code.claude.com/docs/en/accessibility | Screen-reader mode (linear text, labels, numbered menus, plain +/- diffs, bell), reduced-motion/magnifier/colourblind settings, known limitations |
| C-VS | https://code.claude.com/docs/en/vs-code | VS Code/Cursor extension purpose, shared CLI login/history, open-file/selection context, checkpoint rewind in editor |
| C-TERM | https://code.claude.com/docs/en/terminal-config | tmux config for Shift+Enter/notifications, terminal-setup for editor terminals, bell/desktop-notification channels, themes incl. ansi presets, fullscreen/flicker handling |

### Codex (OpenAI)

| ID | URL | Supported |
|---|---|---|
| X-CLI | https://developers.openai.com/codex/cli | Install (standalone/npm/Homebrew), first-run sign-in, rerun-installer update, resume, subagents/skills/plugins/review pointers, `/permissions`/`/status` entry points |
| X-APP | https://developers.openai.com/codex/app | Desktop app: parallel projects/chats, choose-where-to-work, composer Chat/Work toggle, Quick chat, install/sign-in |
| X-NON | https://developers.openai.com/codex/non-interactive-mode | `codex exec` CI use, stderr/stdout split, `--json` JSONL events incl. usage, `--output-schema`+`-o`, `--ephemeral`, exec resume, auth in automation, read-only default sandbox |
| X-SEC | https://developers.openai.com/codex/agent-approvals-security | Sandbox vs approval-policy separation, `workspace-write`/`read-only`/`danger-full-access`, protected paths, network proxy/domain rules, auto-review routing, OTel opt-in |
| X-PERM | https://developers.openai.com/codex/permission-modes | Desktop/IDE/CLI permission modes (Ask / Approve-for-me / Full access / Custom), composer selector, `/permissions` in CLI, reviewer does not expand sandbox |
| X-CUST | https://developers.openai.com/codex/concepts/customization | `AGENTS.md` layers, skills progressive disclosure + global/repo locations, MCP host/client/server, subagents as a customization layer |
| X-SUB | https://developers.openai.com/codex/agent-configuration/subagents | Parallel subagent threads, steer/stop/close, inherits parent sandbox/permission mode, custom agent files cannot override parent permissions/MCP |
| X-REV | https://developers.openai.com/codex/code-review | Review pane scopes (unstaged/staged/commit/branch/last turn), inline line comments, stage/revert per file/hunk, `/review` without modifying tree, PR review flow |
| X-IDE | https://developers.openai.com/codex/ide | IDE extension: open-file/selection/recent-chat context, in-place diff review/keep-edits, Git checkpoints advice, delegate-to-cloud |
| X-HOOK | https://developers.openai.com/codex/hooks | Lifecycle hook events, hash-bound trust review (`/hooks`), managed hooks, background hooks, large-output spilling |

### Hermes Agent (Nous Research)

| ID | URL | Supported |
|---|---|---|
| H-INST | https://hermes-agent.nousresearch.com/docs/getting-started/installation | Desktop bundles vs source installer (`install.sh`/`install.ps1`), what source installer does, `hermes setup --portal`/`hermes model`, Termux/Docker paths |
| H-CLI | https://hermes-agent.nousresearch.com/docs/user-guide/cli | Interactive CLI, resume/`-c`, sessions SQLite store, compression, `/bg` background sessions + bell, busy-input interrupt/queue/steer, `!` shell mode, quick commands, skills-as-slash-commands, status bar cost/context, resize-safe layout, gateway detach/reattach |
| H-CHK | https://hermes-agent.nousresearch.com/docs/user-guide/checkpoints-and-rollback | Opt-in shadow-git checkpoints, `/rollback` preserves hand-edits, `--all`, `/rollback diff`, pre-rollback snapshot, `/undo` conversation-only, size caps/prune |
| H-DEL | https://hermes-agent.nousresearch.com/docs/user-guide/features/delegation | Background delegation handles + durable completion, approvals from background children (deny if no channel), `/agents` monitor steer/stop + cost rollups, cheaper-worker-model strategy, `output_schema` validation |
| H-SEC | https://hermes-agent.nousresearch.com/docs/user-guide/security | Approval modes smart/manual/off, fail-closed timeout, hardline blocklist, user deny globs, once/session/always, unattended `deny` defaults, approver scoping, protected write paths |
| H-DESK | https://hermes-agent.nousresearch.com/docs/user-guide/desktop | Desktop workspace: sidebar pinned/nested-by-agent chats, composer model picker, busy queue editing, Simple/Advanced modes, panes/tabs/windows, minimize-to-tray, status-bar context meter |
| H-MCP | https://hermes-agent.nousresearch.com/docs/user-guide/mcp | MCP stdio+HTTP, `mcp add` tool-selection checklist, per-server include/exclude filtering, OAuth flows incl. SSH paste-back, `${VAR}` secret refs, tool spend limits |
| H-UPD | https://hermes-agent.nousresearch.com/docs/getting-started/updating | Per-install-type update owners, stable/main channels, bundled-app pre-staging + restart-to-update, gateway pause/drain during update, update receipts/fleet check |
| H-TUI | https://hermes-agent.nousresearch.com/docs/user-guide/tui | TUI vs classic CLI (same sessions/commands), modal approval/model pickers, live-work dock (`Ctrl+T`/`Ctrl+R`), mouse presets incl. tmux recommendation, connection-drop reconnect, `/terminal-setup` for VS Code/Cursor/Windsurf |

### GitHub Copilot CLI

| ID | URL | Supported |
|---|---|---|
| G-CON | https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-cli | Interactive/programmatic modes, Shift+Tab ask/execute + plan + autopilot, cloud sandbox sessions, steering/inline rejection feedback, auto-compaction + `/compact` + `/context`, customization list (instructions/MCP/custom agents/hooks/skills/memory), ACP pointer, model/credit usage, manual-approval options |
| G-INST | https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli | Install channels (npm Node≥22 / WinGet / Homebrew / install script / GitHub executables), prerelease variants, `/login` GitHub/Entra, token env vars |
| G-ALLOW | https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/allowing-tools | `--allow-tool`/`--deny-tool` patterns, deny precedence, `--available-tools` vs `--excluded-tools`, saved-approval scopes (`permissions-config.json` location vs global URLs), assisted permissions, `/reset-allowed-tools` |
| G-PROG | https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/run-cli-programmatically | Programmatic `-p` / piped prompt, `-s` silent clean output, `--no-ask-user`, minimal-permissions guidance, CI/GitHub Actions pattern, session export (`--share`) |

---

*End of reference study. Sources fetched 2026-12-11; product documentation changes frequently — re-fetch before citing any behaviour in implementation or marketing.*
