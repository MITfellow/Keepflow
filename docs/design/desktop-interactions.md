# Desktop interactions — approval, composer, modes, changes/undo, shortcuts, copy deck

- **Status:** Design spec only. No code written or changed by this document.
- **Date:** 2026-12-12
- **Targets:** the NEW Desktop chat UI currently being rebuilt by a sibling session. `services/local-core/src/ui.ts` as read for this spec is a **snapshot of the current shell** (status page + headless New-task form); where its copy is reused it is marked Verified. Nothing here claims the new UI exists yet.
- **Companions:** ADR-0021 (local permission taxonomy + plain-language strings), `docs/clients/session-model.md` (modes/approvals target), `docs/clients/FEATURE-MATRIX.md` §8/§10, `docs/desktop-user-guide.md` §2 (CLI parity reference).

## Evidence labels

Every load-bearing claim is labelled:

- **Verified** — read in code/docs today (file cited inline).
- **Inferred** — design proposal in this spec (new behaviour, new copy, or a decision the code does not yet make).

CLI parity is a requirement: where Desktop and CLI must say the same thing, the CLI string is quoted verbatim and Desktop may only adapt presentation (buttons for keystrokes), never meaning.

Sources read for this spec (all read-only): `docs/adr/ADR-0021-local-permission-taxonomy.md`, `docs/clients/session-model.md`, `docs/clients/FEATURE-MATRIX.md`, `packages/cli/src/repl.ts`, `packages/cli/src/harness.ts`, `packages/cli/src/journal.ts` (limits/copy), `services/local-core/src/ui.ts`, `docs/desktop-user-guide.md` §2, `docs/design/00-principles.md`.

## 0. Decisions at a glance (read this first)

| # | Decision | Choice | Why (one line) |
|---|---|---|---|
| D1 | Approval button hierarchy | **Deny is safe-equal at every risk level; Approve once is filled-primary only at low risk. At medium/high/critical, Deny gets initial focus and equal-or-greater prominence; Approve is never autofocused.** | Mirrors the verified CLI fail-closed rule (Enter/EOF/Ctrl-C deny); a GUI primary button + Enter shortcut would invert it. See §1.3. |
| D2 | Enter on a pending approval | **Enter denies, always, at every risk level** (even if focus sits on Approve). Approve by keyboard with `Y`, or Tab to Approve then `Space`. Mouse click always means what it is clicked. | One uniform rule, testable, exact CLI parity. See §1.5. |
| D3 | Composer Enter default | **Default: `Enter` = new line, `Cmd/Ctrl+Enter` = send.** Setting “Send message with Enter” (off by default) restores Enter-send. | Long multi-paragraph tasks are the norm; an accidental send starts a run you then pay approval friction for. Coherent with D2: *Enter never commits.* See §2.1. |
| D4 | Send while running | **Default action is “Queue message”; “Steer…” (stop current run + start this) is secondary and confirmed.** | Queue destroys nothing. Steer is destructive to the in-flight run, so it gets friction proportional to consequence. See §2.7. |
| D5 | Remember scopes | **Three scopes only: once / this task / this project (persisted). No wildcard “always allow this tool” option exists.** | ADR-0021 rule 5: narrowest rememberable rule, never wildcard-all. See §1.4. |
| D6 | Batch approvals | **There is no “Approve all”.** One card expanded at a time; high-risk approvals are never batchable or queue-jumpable. | Each approval binds one exact action by hash; batching would approve actions nobody read. See §1.6. |

---

## 1. Approval flow specification

### 1.1 Card anatomy

One approval = one card, inline in the thread at the point the agent parked. **Verified substrate:** the harness approval view carries `summary`, `detail` (prompt/title/preview/description/risk/affected_resources/scopes), optional `risk`, `toolId`, `stepPath`, `scopes`, and a stable `scopeKey` for remembering (`packages/cli/src/harness.ts:141-155`); the REPL prints summary + detail lines + `risk: …` (`repl.ts:503-505`). **Inferred for Desktop:** `cwd` and agent profile are not in that view today — Desktop must source them from the session (project path + agent entry/thread agent); if either is unavailable the row is omitted, never faked.

| # | Element | Content rule | Source |
|---|---|---|---|
| 1 | Header: “Approval needed” | Fixed string. Never “Confirm?” / “Allow?” alone. | Inferred (notification head S-29 reuses it) |
| 2 | Risk dot + label | Coloured dot **plus** text label, always both (never colour alone). Labels: `Low risk` / `Medium risk` / `High risk` / `Critical risk`. No recorded risk → dot in high colour + label `Risk not recorded — treat as high` (harness never invents a risk: `decideApprovalPolicy` prompts when no risk field exists, `harness.ts:297-302`). | Verified behaviour; label strings Inferred |
| 3 | Exact action (primary line) | The exact command / tool call / path operation, in monospace, wrapped, never truncated silently. Long actions scroll inside the card; a “Show all” expander appears only beyond 6 lines. | Verified fields (`detail` carries exact text, `harness.ts:146-147`) |
| 4 | What this permission means (plain language) | The ADR-0021 sentence for the scope, verbatim (§1.2). One line under the action. | Verified (ADR-0021:18-28) |
| 5 | Where it runs | `In: <cwd>` — the exact working directory the action executes in. | Inferred (session cwd; omit if unknown) |
| 6 | Agent + profile | `Agent: <name> · <entry basename>` and, when the thread pins one, `Profile: <profile name>`. | Inferred (omit if unknown) |
| 7 | Why the agent says it needs this (agent reason) | The agent’s own `prompt`/`description` text, sanitised, labelled `Agent's reason:`. This is untrusted text — render as plain text only, never markup (existing shell rule: `textContent`, `ui.ts` header comment). | Verified fields; label Inferred |
| 8 | What it touches | `Affects: <affected_resources joined>` when recorded (harness `detail` includes `affected_resources`, `harness.ts:437-438`). Omit row when empty. | Verified field |
| 9 | Outside-workspace warning (conditional) | Shown pre-decision whenever the target path/command resolves outside the project root: `Actions outside this workspace cannot be undone.` Exact string, reused in §4. | Inferred placement; journal scope Verified (`journal.ts` snapshots the project tree) |
| 10 | Scope options (radio group) | Once / For this task / For this project — sentences templated in §1.4. Protected-path approvals disable the two remember options with the reason in §1.4. | Verified scopes (`harness.ts:157-163`: `once`/`task`/`project`) |
| 11 | Action row | Deny + Approve once (§1.3), plus `Edit…` when the action is editable (§1.8). | Inferred buttons; keys Verified (§1.5) |
| 12 | Binding line | Small print: `Approving binds to this exact action. If anything changes, you'll be asked again.` For taint-gate approvals whose raw args are not recorded, also show the fingerprint the CLI shows: `args_sha256: <short>` + note that only the fields above are shown (CLI wording, `harness.ts:478-485`). | Verified binding (ADR-0015 via session-model:25); sentence Inferred |

ASCII anatomy:

```text
┌ Approval needed ───────────────────────── ● High risk ─┐
│ npm run build --output /tmp/out/../etc   [exact action]│
│ Can run commands you approve                           │
│ In: C:\work\app   Agent: flagship-agent · Profile: ci  │
│ Agent's reason: Build the project to check for errors. │
│ Affects: /tmp/out                                      │
│ ⚠ Actions outside this workspace cannot be undone.     │
│ (•) Once only   ( ) Rest of this task   ( ) This project│
│ [Deny] [Edit…] [Approve once]                          │
│ Approving binds to this exact action…                  │
└────────────────────────────────────────────────────────┘
```

### 1.2 Scope plain language — ADR-0021 strings, verbatim

Reused exactly as written in ADR-0021 (do not paraphrase, do not synonym-drift). Shown on the card (anatomy row 4) and in the permissions/remembered-approvals settings (§5.4):

| Scope | Risk | Plain language (verbatim) |
|---|---|---|
| `fs.read` | low | “Can read files in the folders you choose” |
| `fs.write` | medium | “Can change files in the project folder” |
| `fs.delete` | high | “Can delete files — asks you first, recorded in the journal” |
| `shell.exec` | high | “Can run commands you approve” |
| `process.manage` | high | “Can start and stop programs it started” |
| `git.read` | low | “Can inspect repository history and status” |
| `git.write` | medium | “Can stage and commit in this repository — pushing asks” |
| `clipboard.read` / `clipboard.write` | medium | “Can read/write the clipboard when you paste or approve” |
| `screen.capture` | high | “Can take screenshots when you approve each one” |
| `app.control` | high | “Can control other apps on this device” |
| `network.local` | medium | “Can reach services on your local network” |

Source: `docs/adr/ADR-0021-local-permission-taxonomy.md:18-28` (Verified). Mode→scope mapping also Verified there (rule 3, line 34): `plan` = `fs.read`+`git.read` only; `ask` = per-action; `edit` = `fs.write` auto inside workspace root, rest asks; `auto` = sandbox + rules, high-risk asks; `restricted` = read-only, no shell.

### 1.3 Button hierarchy — decision D1 + justification

**Decision (Inferred, implementing Verified CLI safety semantics):**

| Risk | Approve once | Deny | Initial focus | Equal-prominence rule |
|---|---|---|---|---|
| Low (`low`/`none`) | Filled primary | Outline secondary | Card container (not a button) | Same row, same height (≥44px), same min-width |
| Medium | Outline secondary | Outline secondary, **focused** | Deny | Same height/width; Deny is the safe default target |
| High / Critical / unknown / protected path | Outline secondary (visually demoted) | **Filled primary** | Deny | Deny ≥ Approve in width; Approve never autofocused |

Rules binding at every risk level:

1. **Deny is never smaller, never icon-only, never below the fold, never a text link.** Label is always `Deny` (plus key hint `N`). It sits left of Approve so the safe action is encountered first (reading order = safety order).
2. **Labels name the scope:** `Approve once`, never bare “OK”/“Allow”/“Yes”. The remember options are radio choices (§1.4), not extra buttons, so the primary button always reads `Approve once` … except edit mode, where it reads `Approve edited action` (§1.8).
3. **Justification.** The CLI is verified fail-closed: empty answer, EOF and Ctrl-C all deny (`repl.ts:509-546`: “denied (empty answer — Enter never approves)”, “approval denied (EOF/Ctrl-C — fail closed)”, unknown input denied). A desktop convention where the filled primary button owns `Enter` would silently make the GUI *less* safe than the CLI for the identical decision. Safe-equal prominence + Deny-focused default reproduces CLI semantics in pointer/keyboard form, following the OS destructive-dialog precedent (safe action default-focused, destructive action present but never default).
4. **Accepted cost:** approving a medium+ action by keyboard takes `Y` or Tab+`Space` — one deliberate extra step, proportional to risk. Mouse users are unaffected (click intent is unambiguous).
5. **Forbidden:** “Approve all”, “Always allow” (tool-wide), auto-approving after a timeout, countdown timers on approval cards. Expiry, where the kernel applies it, resolves as **deny** (fail-closed; cf. harness: rejecting/returning nothing is treated as denied, `harness.ts:184-188`).

### 1.4 Scope options — exact sentences (templated)

Three scopes exist in code today (`once`/`task`/`project`, `harness.ts:158`; CLI keys `y`/`t`/`p`, `repl.ts:514-535`). Desktop labels them in plain words. **There is no fourth, broader “always allow this tool everywhere” option** (ADR-0021 rule 5: narrowest rememberable rule, never wildcard-all — Verified). The brief’s “always-in-project” is realised as the persisted project scope sentence below (CLI-parity storage in `.agentstore/trust.json`, `repl.ts:523-535`).

Template variables: `{cmd}` = exact command prefix (parsed prefix, never raw regex — ADR-0021, Verified), `{path}` = exact path/glob, `{project}` = project folder name.

**Command-prefix family** (`shell.exec`):

| UI label | Exact sentence template | Example (rendered) |
|---|---|---|
| Once only | `Approve once: run \`{cmd}\` in {cwd} right now. This exact command only — it will ask again next time.` | “Approve once: run `npm test` in C:\work\app right now. This exact command only — it will ask again next time.” |
| Rest of this task | `Approve for this task: allow \`{cmd} …\` (same command prefix) in {cwd} for the rest of this task. It will ask again in a new task.` | “Approve for this task: allow `npm test …` (same command prefix) in C:\work\app for the rest of this task. It will ask again in a new task.” |
| This project (always in this project) | `Always in this project: allow \`{cmd} …\` in this project until you revoke it. Saved in .agentstore/trust.json. Other projects still ask.` | “Always in this project: allow `npm test …` in this project until you revoke it. Saved in .agentstore/trust.json. Other projects still ask.” |

**Path family** (`fs.write` / `fs.delete` / `fs.read`):

| UI label | Exact sentence template | Example (rendered) |
|---|---|---|
| Once only | `Approve once: {change} \`{path}\` right now. This exact file only — it will ask again next time.` (`{change}` ∈ `change` / `delete` / `read`) | “Approve once: delete `build/old.log` right now. This exact file only — it will ask again next time.” |
| Rest of this task | `Approve for this task: allow changing files under \`{dir}\` for the rest of this task. It will ask again in a new task.` | “Approve for this task: allow changing files under `src/` for the rest of this task. It will ask again in a new task.” |
| This project (always in this project) | `Always in this project: allow changing files under \`{dir}\` until you revoke it. Saved in .agentstore/trust.json. Other projects still ask.` | “Always in this project: allow changing files under `src/` until you revoke it. Saved in .agentstore/trust.json. Other projects still ask.” |

**Per-use families** (`clipboard.*`, `screen.capture`): only “Once only” is ever offered (ADR-0021: per-use only — Verified). Sentence template: `Approve once: {action} right now. This will ask again next time — it is never remembered.` (`{action}` ∈ `read the clipboard` / `write to the clipboard` / `take a screenshot`.)

**Protected paths** (credentials, SSH keys, browser profiles, `.env*`, cloud credential dirs — ADR-0021 rule 2, Verified): remember options are disabled (visible, not hidden) with this exact reason under the radio group:

> `Remembering isn't offered for protected files. Each access needs its own approval — that's deliberate.`

**Persistence failure (CLI parity):** if saving the project scope fails, approve once only and say so — CLI string adapted: toast `Couldn't save this project's approval — approved once only. It'll ask again next time.` (source Verified: “warning: could not persist the project approval; approving once only.”, `repl.ts:531`.)

**Remembered-scope auto-approval notice (Verified behaviour):** when a remembered scope matches, the harness emits `approval auto-approved (remembered scope: …)` (`harness.ts:809`). Desktop renders this as a quiet thread line, never a card: `Auto-approved — remembered for this project: `npm test …`. Manage in Settings → Remembered approvals.`

### 1.5 Keyboard map on the card

CLI keys are Verified (`repl.ts:15-17, 500-547`): `y` once, `n` deny, `t` task, `p` project; empty line / EOF / Ctrl-C deny. `e` (edit) and `?` (help) are **Inferred additions for Desktop** (Brief F) — the CLI has no edit key today.

| Key | Desktop behaviour | CLI parity note |
|---|---|---|
| `Y` | Select “Once only” and approve (submits immediately) | = CLI `y` “approved once” |
| `T` | Select “Rest of this task” and approve | = CLI `t`; confirmation sentence §1.4 |
| `P` | Select “This project” and approve | = CLI `p`; prints exact scope first (Desktop: sentence in §1.4 is visible before submit) |
| `N` | Deny | = CLI `n` “denied” |
| `E` | Open editor (§1.8) | New in Desktop |
| `?` (Shift `/`) | Open shortcuts sheet (§6) without deciding | New in Desktop |
| `Enter` | **Deny** (decision D2) — intercepted at card level; never activates a focused Approve button | = CLI “Enter = deny” (`repl.ts:506, 542`) |
| `Space` | Activates the focused button (standard) — the keyboard path to Approve | — |
| `Tab` / `Shift+Tab` | Move between radio group → Deny → Edit… → Approve once; focus ring always visible | — |
| `Esc` | Deny **only** when focus is in the card and no edit field is open; in the edit field, `Esc` cancels the edit and returns to the unchanged action (never denies silently from inside text entry) | Cf. CLI Ctrl-C at approval = deny (`repl.ts:303-304`) |
| `Ctrl/Cmd+C` while card focused | Deny (fail-closed parity) | = CLI approval Ctrl-C deny |

Guards (binding): single-letter keys fire **only** when an approval card is pending **and** focus is inside the card region (or the composer is empty and blurred). They never fire while typing in the composer, a text field, or settings. `Y`/`T`/`P`/`N`/`E` are case-insensitive; with `CapsLock` they still work. The hint line under the action row is always visible on the active card:

> `Y approve once · N deny · T for this task · P for this project · E edit · ? shortcuts · Enter denies`

This preserves the CLI token order and meaning (CLI verbatim: `answer: y approve once, n deny, t approve + remember for this task, p approve + remember for this project (Enter = deny)`, `repl.ts:506`).

### 1.6 Queue behaviour — multiple pending approvals

Verified substrate: the harness resolves approvals strictly one at a time in arrival order (`resolvePending` shift loop, `harness.ts:796-848`; REPL discards typed-ahead input before prompting, `repl.ts:501, 257-260` — “clear pending input before approvals”).

Desktop rules (Inferred presentation over that serial substrate):

1. **One expanded card.** The oldest pending approval is expanded and actionable. Others render as collapsed one-line stubs above it in arrival order: `● High risk — run \`npm run deploy\` — waiting`. Stubs are buttons: clicking one expands it and parks the current card (undecided state preserved; nothing is auto-decided by switching).
2. **Count badge.** Thread header + sidebar thread row show `Approvals waiting (N)`; the Approvals destination badge (FEATURE-MATRIX §8.11) shows the cross-thread total. Badge text is pluralised correctly (`1 approval waiting` / `2 approvals waiting`).
3. **Focus management.** On card resolution, focus moves to the next pending card’s container and an `aria-live="polite"` announcement fires: `Approved once. 1 approval waiting: <exact action, first line>.` Focus never lands on Approve for medium+ (D1); for low risk it lands on the card, and `Y` is the fast path. Focus is never dropped to `<body>` while approvals remain.
4. **Never batch high-risk.** There is no bulk action (D6). A high/critical stub cannot be approved from the stub — it must be expanded and read. Low-risk stubs may not be bulk-approved either; verbosity is not the risk. (If a future “approve remaining low-risk in this task” is ever proposed it needs its own ADR; this spec forbids it.)
5. **Order integrity.** Approvals decide in the order presented; there is no skip-ahead submit. Expanding another stub to *read* is allowed; deciding out of order is not (the run is parked on the oldest).
6. **Expiry/disappearance.** If a pending approval expires or is withdrawn before decision, its card/stub is replaced inline by the system line `This approval expired and was denied. Nothing ran.` (fail-closed; cf. S-16) and focus advances. No silent removal.

### 1.7 Denial feedback path

Verified engine semantics: a denial marks the run approval-blocked when it cannot complete (`harness.ts:804-806, 887`); the session records `approval denied: <ids>` (`harness.ts:137-139`); the agent may continue on a deny path or the run ends blocked (session-model S-033 behaviour).

Desktop path (strings Inferred unless noted):

1. **Immediate (≤1 frame):** card collapses to a decided stub `Denied — <exact action, first line>`; inline confirmation under it: `Denied. The agent was told it can't do this. It may try a safer way or stop.` If the run then ends blocked, the standard run-status line follows (§5.2 pattern).
2. **Thread system line (persisted):** `Approval denied: <exact action>. The agent continued without it.` / when the run ends: `Approval denied: <exact action>. Run ended — it needed this to continue.` (Mirrors the Verified persisted denial record.)
3. **Optional note to agent:** after Deny, a one-line optional field appears on the decided stub: `Add a note for the agent (optional)` with `Send note` link-button. Empty = nothing sent. This is the only post-denial capture; there is no mandatory reason modal (denial must stay one keystroke — `N`).
4. **No shaming/confirmshaming copy** anywhere in this path (design principles: no confirmshaming). Deny is never labelled “Block agent forever”.

### 1.8 Edit-then-approve (`E`) — reset-binding warning

Verified constraint: approvals bind the **exact** action by hash (ADR-0015; args bound so “what runs is exactly what you approved”, `docs/desktop-user-guide.md:248-251`). The CLI has no edit path today (no `e` key in `repl.ts`) — this subsection is **Inferred** design for Desktop, and it must preserve the binding invariant by construction.

Flow:

1. `E` (or `Edit…` button) opens the exact action in an inline editor (monospace textarea for commands; path field for file ops). Card chrome stays; risk dot/label stay (recomputed server-side on submit — if risk changes, the card re-renders with the new label before any approve is possible).
2. **First edit** immediately shows the reset-binding warning (exact copy, amber-left-border callout, also the `aria-live` announcement):

> `You changed this action. The original approval no longer applies — the agent will be asked to confirm this edited version, and nothing runs until you approve it.`

3. The original fingerprint line is struck through and replaced: `Original binding <short-hash> — void after edit` → `New binding will be created when you approve the edited action`.
4. Approve button label becomes `Approve edited action`. Submitting sends the **edited** action as a fresh approval request (new binding); if the agent/system rejects the edit, the card returns with: `The edited action couldn't be used: <reason>. The original action is unchanged — review it again.` and the editor closes, restoring the original exact action.
5. `Esc` in the editor cancels edits and restores the original action text (no decision taken). `Cmd/Ctrl+Enter` in the editor re-renders the edited card for final review; it never approves directly. `Enter` in the editor inserts a newline — only `Y`/click/`Space`-on-focused-button approves, exactly as §1.5.
6. If the action type is not editable (e.g. per-use clipboard/screen capture, taint-gate tool calls with unrecorded raw args — Verified limit, `harness.ts:484-485`), `Edit…` is absent and `E` does nothing; no fake editor is shown.

---

## 2. Composer behaviour

Composer scope: FEATURE-MATRIX §8.4 (Desktop composer missing today; web substrate partial). `services/local-core/src/ui.ts` current form is a snapshot reference only: `maxlength="10000"` on the task textarea (Verified, `ui.ts:72`), mode select labels reused in §3.

### 2.1 Enter decision (D3) + setting

- **Default (Inferred decision):** `Enter` inserts a newline; `Cmd+Enter` (macOS) / `Ctrl+Enter` (Windows/Linux) sends. Rationale: desktop tasks are multi-paragraph instructions, often pasted; one stray `Enter` mid-draft must not start a run (which then parks on approvals). This makes both irreversible composer gestures — send and approve — require an explicit chord/click/key, never bare `Enter`.
- **Setting:** `Send message with Enter` (toggle, default **off**; deck S-37 with help text). When on: `Enter` sends, `Shift+Enter` inserts a newline, `Cmd/Ctrl+Enter` also sends. The composer footer hint updates live (exact strings):

| State | Footer hint (exact) |
|---|---|
| Default | `⌘↵ to send · ↵ new line` (macOS) / `Ctrl+↵ to send · ↵ new line` (Win/Linux) |
| Enter-send on | `↵ to send · ⇧↵ new line` |

- **CLI divergence, stated honestly:** the CLI submits on `Enter` because it is line-based (continuation via trailing `\`, Verified `repl.ts:626-635`). Desktop’s setting exists so CLI users can match that habit in one toggle; the default differs because the surface differs (multi-line editor vs line reader).
- **Exceptions where `Enter` never inserts a newline:** inside an open `@`/`/` completion menu, `Enter` accepts the highlighted item (§2.5–2.6); inside the approval editor, §1.8 rule 5.

### 2.2 Multi-line growth + character limit

- Composer auto-grows from 1 to 8 visible lines, then scrolls internally (no page scroll hijack). No manual resize handle in v1 of the new UI.
- Limit: **10,000 characters** retained from the current shell (Verified `ui.ts:72`; guide §2.1). At 9,500+ characters the counter appears (`9,612 / 10,000`); typing past the limit is blocked with the inline error (never silent truncation):

> `This message is over the 10,000-character limit. Shorten it or split it into two messages — nothing was sent.`

### 2.3 Paste collapse

**Inferred thresholds (product-open, §7):** a paste is collapsed into a chip when it is **> 2,000 characters or > 20 lines** (either condition). Below both, it inserts inline.

- Chip rendering (exact): `[Pasted text · 1,240 characters · 34 lines] [Show]` — pluralisation correct (`1 character`, `1 line`). `Show` expands to the full text in a read-only block inside the composer with `Hide` to re-collapse; the underlying message text is identical either way (collapse is display-only).
- The chip is removable like an attachment (× button, `aria-label="Remove pasted text"`), and keyboard-focusable.
- Multi-line pastes that *look* like commands (leading `/` lines) are still plain text once collapsed/pasted into a non-empty composer — slash commands only trigger by typing `/` at composer start (§2.6), so a paste can never execute a command by accident.

### 2.4 Attachments

**Inferred limits (flagged product-open §7; 10 MB echoes the Verified journal per-file cap `MAX_FILE_BYTES = 10 × 1024 × 1024`, `journal.ts:89`):** max **5 attachments per message**, max **10 MB per file**, max **25 MB total per message**. Allowed types are a product decision (§7); the rejection copy is type-agnostic so it survives the choice.

- Attached files render as chips above the composer: name (truncated middle), size, × remove (`aria-label="Remove attachment <name>"`). Footer counter when any attached: `2 attachments · 1.4 MB of 25 MB`.
- Rejections (never silent, draft preserved):
  - Too large: `“<name>” is 14.2 MB — attachments are limited to 10 MB each. It wasn't added; your message is unchanged.` (deck S-17)
  - Too many: `You can attach up to 5 files to a message. “<name>” wasn't added — remove one first.` (deck S-18)
  - Wrong type (when the allow-list lands): `“<name>” can't be attached — that file type isn't supported yet. Supported: <list>. Your message is unchanged.`
- **Honesty note (Verified gap):** the web composer today collects attachment *names only* — files are never uploaded/read (FEATURE-MATRIX 4.3c). Until the new UI truly uploads, chips must say so: under the attachment row, `Attached files are listed by name only for now — the agent can't read them yet.` Do not ship chips that imply content the agent receives.

### 2.5 `@`-mention completion

Triggers for: project files, saved agents. (Threads/commands are `/`, §2.6.)

- **Trigger:** typing `@` at a word boundary (start of composer, after whitespace/newline). Inside an email-like token (`a@b`) no menu opens.
- **Filtering:** case-insensitive substring match on name/path as you type; max 8 rows; row shows kind icon-text (`File`/`Agent`), name, and path/unit for disambiguation. Empty query right after `@` shows recents/first 8 files.
- **Keys:** `↑`/`↓` move highlight (wraps), `Enter`/`Tab` accept, `Esc` closes the menu and leaves the typed text untouched, click accepts. Continuing to type space ends the token (accepted mention becomes a styled chip in the text, removable with `Backspace` when caret is immediately after it).
- **No-match row (exact):** `No files or agents match “<query>”. Press Esc to keep typing.` — `Esc` then returns control to plain typing; there is no dead-end modal.

### 2.6 `/`-command completion

**Verified CLI surface:** commands are line-start tokens parsed after `/` (`repl.ts:648-651`), unknown command → `unknown command /<cmd> — type /help` (`repl.ts:918`); `/help` text is the catalog (`repl.ts:166-192`). Desktop reuses that catalog (subset per build order) with a completion menu.

- **Trigger:** `/` as the **first character** of the composer. Elsewhere `/` is plain text.
- **Filtering:** case-insensitive prefix-then-substring match over the catalog; each row shows `/name`, one-line plain-English gloss, and argument hint when applicable (e.g. `/mode` → `plan · ask · edit · auto · restricted`; `/resume` → `session id prefix — see /threads`). Max 8 rows.
- **`Esc` semantics (menu-first ladder, binding everywhere):** 1st `Esc` closes the completion menu only (text intact); next `Esc` (no menu) blurs composer / cancels edit (§1.8); `Esc` **never** stops a run or decides an approval by itself (stop has its own explicit control, §2.8). This prevents the classic accident of silencing a menu and killing a run with one more press.
- **Submit:** accepting a no-argument command runs it immediately; accepting an argument command inserts `/name ` and returns focus to bounds. Unknown typed command on send → inline error reusing CLI meaning: `Unknown command /<cmd> — type /help to see what's available. Nothing was sent.` (inline string in this section; not a §5 deck entry)
- Verbatim catalog lines Desktop must not reword (Verified, `repl.ts:180-191` meanings): `/changes` “file changes from the last journaled run”, `/undo` “undo the last journaled run (your later edits are kept)”, `/steer` “stop the current run, then start <task> (v1: no in-place steering)”.

### 2.7 Send-while-running: Steer vs Queue (D4)

**Verified:** CLI steer = stop current run + start new task, honestly labelled “v1 has no in-place steering” (`repl.ts:184, 754-758`; `harness.ts:611`). Queue is **target/unbuilt** (session-model: “steer = stop + new task (labelled); queue/branch = target”, Verified; FEATURE-MATRIX 4.11). The Queue copy below is therefore **Inferred/target** — if the rebuild ships before queue semantics land, ship Steer only with its honest label and omit Queue (fallback in §7).

While a run is active in the thread, the send button becomes a split control:

| Action | Exact label | Consequence copy (shown before committing) |
|---|---|---|
| Queue (primary, default `Cmd/Ctrl+Enter` target) | `Queue message` | No dialog. Toast (S-48) + queued chip in thread: `Queued — sends when the current run finishes. It hasn't started anything yet.` Chip actions: `Send now instead` (opens Steer confirm), `Discard` |
| Steer (secondary) | `Steer…` | Confirm sheet (exact): Title `Stop the current run and start this message?` Body `Steer stops the running task now, then starts your message as a new run. Work already done stays in this thread; the stopped run's file changes stay on disk and in Changes. Nothing is deleted — but the stopped run does not resume.` Buttons: `Stop current run and start` (primary) / `Keep current run` (safe, focused by default) |

- `Cmd/Ctrl+Enter` while running queues (never steers implicitly). Steer always requires the confirm (mouse) or `S` key on the confirm sheet — there is no one-key steer.
- On steer, thread system line: `Steered: stopped the previous run and started your message. The stopped run's output is kept above.` (S-49).

### 2.8 Stop semantics per state

| Thread state | Stop control | Exact behaviour + copy |
|---|---|---|
| Idle / completed / failed | Hidden (or disabled when surfaced) | Current shell disables Stop when ended (Verified `ui.ts:597-599`) — keep that. |
| Running | `Stop run` button in run header + `Cmd/Ctrl+.` (§6) | Status line `Stopping…` (S-26) → `Stopped. Partial output is kept above.` Grace period then forceful stop (Verified guide §2.1: “short grace period, then is stopped forcefully”); if force-stop is needed, line becomes `Stopped (forced after the grace period). Partial output is kept above.` |
| Waiting approval (card open) | Card keeps Deny; run header shows `Stop run` | Stop = **deny the pending approval, then stop** — never approves the remainder. Pre-stop line: `Stopping — the waiting approval was denied. Nothing else will run.` |
| Running + queued message | `Stop run` as above | Stopping does **not** auto-start the queue. Chip becomes `Queued message waiting — [Start now] [Discard]`. `Start now` = steer-confirm path (§2.7). |
| Approval auto-approved by mode policy (§3) | n/a | Nothing to stop; policy approvals render as quiet lines (§1.4), never cards. |

### 2.9 Draft persistence per thread

- Draft text (including collapsed-paste chips) autosaves per thread, debounced ~500ms after typing stops (**Inferred** interval; behaviour binding, interval tunable). Restored verbatim on thread switch/reopen; cleared only on **successful** send. Failed send keeps the draft and refocuses the composer with caret preserved.
- Attachments persist as *references* (name/size) with the draft, not content blobs, until upload semantics land (§2.4 honesty note).
- Status affordance: composer footer shows `Draft saved on this device` (S-28) fading after 2s; while saving, `Saving draft…` (S-27). No toast spam per keystroke.
- New-thread composer has its own draft slot (keyed by “new thread” until first send creates the thread).

### 2.10 History: up-arrow recall

- `↑` with caret on the first line (or composer in single-line collapsed state) recalls the previous **sent** message in this thread; repeated `↑` walks back; `↓` walks forward past the newest returns to the stashed in-progress draft (typing preserves the stash — recall never destroys unsent text).
- While a completion menu is open, `↑`/`↓` navigate the menu instead (§§2.5–2.6). While an approval is pending, `↑` in the composer does nothing to the card (focus rules §1.5) — history recall never decides anything.
- History is per-thread first, then device-global when the thread has no earlier messages (Inferred ordering).

---

## 3. Modes in UI

Mode tokens are Verified (`plan`/`ask`/`edit`/`auto`/`restricted`, `harness.ts:58-62`); picker labels are Verified from the current Desktop shell (`ui.ts:81-85`) and the user guide (§2.1 table). Consequences restate ADR-0021 rule 3 + the CLI policy summary (Verified verbatim: “plan denies, ask prompts, edit prompts unless low-risk, auto prompts only high-risk, restricted denies all”, `repl.ts:187-188`).

| Mode | Picker label (exact, Verified) | One-line consequence (shown under picker / in menu) | Approval behaviour |
|---|---|---|---|
| `ask` (default) | `Ask before acting` | “The agent asks before acting; you'll approve each step that needs permission.” | Prompts every approval (CLI: ask prompts) |
| `plan` | `Plan first` | “Read-only planning — it can read files and look at repo history, but it can't change things or run commands.” | Approvals denied (plan denies) |
| `edit` | `Edit files automatically` | “It can change files inside the project folder on its own; anything else still asks.” | Low/none-risk auto-approved; rest prompt (CLI verified `harness.ts:325-329`) |
| `auto` | `Work on its own` | “Rules decide — routine steps run on their own; risky actions still ask you first.” | Non-high-risk auto-approved; high/critical prompt (CLI verified `harness.ts:330-334`) |
| `restricted` | `Restricted` | “Read-only, no running commands. Used automatically for untrusted projects.” | All approvals denied (restricted denies all) |

Picker rules (Inferred): label order follows the current shell (ask, plan, edit, auto, restricted). The picker lives in the composer toolbar (agent · location · mode cluster, FEATURE-MATRIX §8.4 target) and in Settings → Approvals as the default for new threads (S-36). Mode is always visible while a run is active (status line: `Mode: Ask before acting`).

**Switcher inline labels** (menu items append the consequence as secondary text, same strings as the table). Selecting a more permissive mode (`edit`/`auto`) from `plan`/`restricted` requires no extra modal — the consequence line is the disclosure; the switch itself is the consent. Selecting `restricted` mid-run takes effect immediately per rules below.

**Switching mid-run (binding rules; substrate Verified `session.setMode`, `harness.ts:588-590`):**

1. New mode applies to the **next** approval policy check. It never retroactively approves or denies a pending card — the open card stays open with its original risk/labels until decided.
2. Actions auto-approved under the old mode stay approved and appear as quiet policy lines with the mode named: `Auto-approved (Edit files automatically: low risk).`
3. Confirmation toast on switch (S-52): `Mode changed to <label>. It applies from the next approval — the waiting one is unchanged.` If no approval is pending: `Mode changed to <label>.`
4. If the run is headless/background (no card possible), switching to a stricter mode mid-run denies subsequent prompts fail-closed (headless rule Verified: denied unless low-risk+auto, `harness.ts:312-316`); thread line: `Mode tightened to <label> — later approvals will be denied in this background run.`

**Restricted-mode banner for untrusted projects (exact copy; trust model Verified `repl.ts:338-357`, `.agentstore/trust.json`):** shown pinned under the thread header whenever the project is untrusted, and the trust question is asked **once per project** before the first run (never nagged per message):

> **Restricted mode — this project isn't trusted yet.** The agent can read files here, but it can't run commands or change files, and approvals are denied. `harness v1 loads no hooks/config from this folder` applies until trusted-local loading lands — Desktop must not imply project config is running.
> [Trust this project] [Keep restricted]

- Button semantics: `Trust this project` persists trust (CLI `y`); `Keep restricted` persists restricted (CLI non-`y`, incl. `Enter` = [y/N] default No — Verified `repl.ts:339-353`). In Desktop, `Enter` on the banner’s focused button follows normal button rules, but the banner itself never autofocuses `Trust…` — initial focus is `Keep restricted` (D1/D2 safety parity).
- Toasts after choice: trusted → `Project trusted. Mode is now <current picker label> — you can change it anytime.`; kept → `Kept restricted for this project. You can trust it later from the banner or Settings → Project trust.` (S-46 entry point).
- CLI line this adapts (quoted for parity, not rendered verbatim in GUI): “not trusted — restricted mode (CLI policy v1): approvals will be denied; untrusted project safeguards on.” (`repl.ts:353`).

---

## 4. Changes / undo UX

Substrate is Verified: File Journal snapshots before/after per run; hash-guarded undo; protected files never copied; >10 MB files hashed-not-copied → unrestorable (`journal.ts:11-23, 89-93`; guide §2.4). CLI surfaces: `/changes`, `/undo` (`repl.ts:837-913`). Desktop target (FEATURE-MATRIX 8.6 missing today): a Changes panel per thread/run.

### 4.1 `/changes` row anatomy

Header (exact template, adapted from Verified CLI header `Journal <id> — N changes (<protectedNote>)`, `repl.ts:858`):

> `Changes from run <short-id> — <summary line §4.2>`

Row (one per file, grouped Added → Modified → Deleted, path-sorted within group):

| Element | Content |
|---|---|
| Kind chip | `Added` / `Modified` / `Deleted` (text + tint; never colour alone) |
| Path | Project-relative posix path, monospace, wrapped |
| Size delta (modified only) | Human units in Desktop, e.g. `(2.1 KB → 3.4 KB)` — CLI prints bytes `(X -> Y bytes)` (`repl.ts:865`); Desktop humanises but keeps before→after direction |
| Diff affordance | `View diff` button when line diff exists; expands inline (added/removed lines, plain text rendering only). Binary/large diffs say `Diff not shown — this file is binary or too large to preview safely.` |
| Protected touch (when counted) | Footer line, not a row: `Protected files touched: N (content never copied)` — adapts Verified CLI string (`repl.ts:855-857`). Protected files never get rows with content. |

Empty states: no journal → `No changes recorded for this run yet. Changes are captured automatically when saving is on.` (adapts Verified `repl.ts:853`); `--no-persist` equivalent → `Saving is off for this session, so no changes were captured — there's nothing to review or undo.` (adapts Verified `repl.ts:839`).

### 4.2 Diff summary line format (exact templates)

> `{n} file[s] changed: {a} added, {m} modified, {d} deleted`

Omit zero-count groups, pluralise correctly. Examples (rendered): `3 files changed: 1 added, 1 modified, 1 deleted` · `1 file changed: 2.1 KB → 3.4 KB in src/cart.ts` is **not** used — size stays per-row (§4.1); the summary is counts only, plus the protected footer when N > 0:

> `Protected files touched: 1 (content never copied). They can't be restored by undo.`

### 4.3 Undo confirm (exact copy)

Entry points: Changes panel `Undo this run` button; `/undo` command. Confirm sheet:

> **Title:** `Undo this run's file changes?`
> **Body:** `Files this run changed will go back to how they were before it started. Edits you made after the run are kept — anything you've touched since won't be overwritten. Actions outside this workspace cannot be undone.`
> **Buttons:** `Undo these changes` (primary) · `Keep changes` (safe, initially focused)

Keyboard: `Enter` activates the focused button only after explicit Tab (the sheet traps focus; bare `Enter` with no deliberate focus = `Keep changes` — same D2 spirit: the confirm’s safe default owns bare Enter). `Esc` = `Keep changes` (no-op close, nothing refused loudly).

### 4.4 Refuse / conflict cases (exact strings)

Each Desktop string below is production copy; the Verified journal/CLI source it must not contradict is cited. Refusals are listed per-file after an undo attempt (never a single opaque failure), and the undo summary (§4.5) precedes them.

| Case | Desktop exact string | Verified source |
|---|---|---|
| Edited since run (conflict) | `<path> — changed since the run, so it was left exactly as you edited it.` | journal: “content changed since the run; left untouched” (`journal.ts:1145,1183`); CLI prints `conflict <path>: <reason>` (`repl.ts:904`) |
| Protected file | `<path> — protected file: its contents are never copied, so undo can't restore it. Check it by hand if the run touched it.` | journal: “protected path; the journal never touches it” (`journal.ts:1119`); guide §2.4 |
| Too large / missing blob (unrestorable) | `<path> — can't be restored: the copy from before the run wasn't saved (file too large, over 10 MB, or missing).` | CLI: “before content was not copied (too large or missing blob)” (`repl.ts:907`); cap Verified `journal.ts:89` |
| Blob hash-check failed | `<path> — wasn't restored: the saved copy failed its integrity check, so it wasn't trusted.` | journal: “journal blob failed its hash check; not restored” (`journal.ts:1193,1224`) |
| Recreated after run (deletion undo) | `<path> — was recreated after the run, so undo left it alone rather than overwrite your file.` | journal: “path was recreated after the run; refusing to overwrite it” (`journal.ts:1202`) |
| Unsafe/skipped path | `<path> — outside the project or in a skipped folder; not touched.` | journal: “unsafe path outside the project root; not touched” / “path under a skipped directory; not touched” (`journal.ts:1115,1123`) |
| Already undone (second undo) | `This run was already undone — nothing changed this time.` | CLI: “already undone — nothing changed” (`repl.ts:896`); journal no-op (`journal.ts:1093`) |
| No journal to undo from | `There's nothing to undo yet — no run has recorded changes in this thread.` | Adapts Verified `repl.ts:888` |
| Journal capture aborted (budget) | `This run has no undo record — it touched more files than the journal can capture (over 5,000 files or 200 MB), so capture was skipped before anything was written. The run's changes are still on disk.` | Verified limits `journal.ts:91-93`; guide §2.4 |

Refuse-all guard: if **every** change conflicts, the sheet does not half-run silently — after the attempt the panel shows the per-file list above plus: `Undo finished, but nothing was restored — every file had changed since the run. Your edits are all kept.` Undo is all-or-per-file-honest, never all-or-nothing opaque.

### 4.5 Undo success summary (exact template)

> `Undo complete — restored {r}, deleted {d}. Kept {c} (changed since the run). Couldn't restore {u} (see list below).`

Mirrors Verified CLI counts (`restored/deleted/conflicts/unrestorable`, `repl.ts:900-901`) in plain words; omit zero groups with correct grammar (`Undo complete — restored 2 files.`). Per-file refusal rows follow (§4.4).

### 4.6 “Outside the workspace” warning placement (binding)

Exact string everywhere: **`Actions outside this workspace cannot be undone.`**

1. **Pre-decision:** approval card anatomy row 9 (§1.1) whenever target resolves outside project root — *before* the user commits, not after.
2. **Changes panel header:** shown once under the summary line whenever the run recorded outside-workspace effects (or journal scope note when capture was project-only): `Note: actions outside this workspace cannot be undone.`
3. **Undo confirm body:** third sentence of §4.3 — the last chance to learn the limit before acting.

No placement may bury it in a tooltip only; it must be visible text at decision time.

---

## 5. System copy deck — production-ready strings

Numbered deck. Count = **52 entries (S-01–S-52)**. Placeholders: `<name>`, `<count>`, `<reason>`, `<label>`, `<action>`, `<file>`. Error entries follow the mandatory **3-part pattern**: *what happened / why (when known) / what to do next* — one string, three sentences max, no apology theatre, no “Oops!”, no exclamation marks (design principles). “Couldn't …” (no apostrophe-s contractions in error heads — matches current shell voice: “Could not load…”, `ui.ts`).

### 5.1 Empty & availability states (S-01–S-12)

| ID | Exact string | When |
|---|---|---|
| S-01 | `No threads yet. Start a new thread and it'll appear here.` + button `New thread` | Thread list empty |
| S-02 | `No agents in your catalog yet. Agents you install or create will show up here.` | Catalog empty (cf. shell “No agents were returned by the cloud catalog yet.” — tightened) |
| S-03 | `No local agent projects were found in the configured folders yet.` | Reuses Verified shell string (`ui.ts:380`) |
| S-04 | `No approvals waiting. You're all caught up — new approval requests will appear here.` | Approvals centre empty |
| S-05 | `No tasks have been started on this device yet.` | Reuses Verified shell string (`ui.ts:655`) |
| S-06 | `This thread has no messages yet.` | Reuses Verified shell string (`ui.ts:445`) |
| S-07 | `You're offline — the cloud couldn't be reached. Local threads and files on this device still work; anything that needs the cloud will wait. [Check again]` | Cloud unreachable while core up (shell `cloud_unreachable` handling, `ui.ts:307-308`) |
| S-08 | `AgentStore's local helper isn't responding. Tasks can't start until it's back. Quit and reopen AgentStore, or check that the local service is running, then try again. [Check again]` | Core-down (loopback probe fails; cf. REPL boot probe, `repl.ts:482-498`) |
| S-09 | `This device's permission has expired, so the local helper will refuse new work until it's refreshed. Reconnect this device, then try again.` | Policy-expired state (CLI boot line Verified wording, `repl.ts:493`: “device policy expired — Local Core will refuse pairing and agent lists until resolved”) |
| S-10 | `Paused by your workspace admin (kill switch on). Nothing will run or pair on this device until it's turned off. If you didn't expect this, contact your workspace admin.` | Kill-switch state (same Verified boot line; propagation itself is C-7 — currently unbuilt locally, FEATURE-MATRIX C-7) |
| S-11 | `This device was removed, so it can no longer run agents or receive approvals. Reconnect it from a paired device to use it again.` | Device-revoked (C-2 registry unbuilt — copy ready ahead of enforcement) |
| S-12 | `No sandbox is available on this device right now, so local runs are refused rather than run unsandboxed. You can run in the cloud instead. [Run in cloud]` | Sandbox-unavailable (fail-closed invariant, session-model:88 “refuse local execution, offer cloud”) |

### 5.2 Errors — what happened / why / what to do (S-13–S-22)

| ID | Exact string | Case |
|---|---|---|
| S-13 | `Threads couldn't be loaded. The list on this device may be out of date. Choose “Check again” to retry — your threads aren't deleted.` | Load threads (3-part; shell retry voice Verified) |
| S-14 | `Agents couldn't be loaded. The catalog may be busy or unreachable. Choose “Check again” to retry.` | Load agents |
| S-15 | `Your message wasn't sent, and nothing started. <reason>. Fix that, then send again — your draft is kept below.` | Send/start failure (`<reason>` = short plain cause, never a stack trace) |
| S-16 | `This approval expired and was denied — nothing ran. If you still want this done, ask again and approve the new request when it appears.` | Expired approval (§1.6 rule 6) |
| S-17 | `“<file>” is <size> — attachments are limited to 10 MB each. It wasn't added; your message is unchanged.` | Attachment too large (§2.4) |
| S-18 | `You can attach up to 5 files to a message. “<file>” wasn't added — remove one first. Your message is unchanged.` | Too many attachments (§2.4) |
| S-19 | `The run couldn't be stopped just now. It may have already finished — check the status line above. If it's still running, try Stop once more.` | Stop failure |
| S-20 | `Undo couldn't finish. <reason>. Nothing half-undone was hidden — see Changes for exactly what did and didn't change.` | Generic undo failure (per-file specifics §4.4) |
| S-21 | `Not paired yet. Run the pairing command shown in Settings, then choose “Check again”. Pairing once connects this machine to your catalog.` | Not paired (adapts Verified shell strings `ui.ts:310,743`) |
| S-22 | `This thread couldn't be saved just now, so new messages may not be kept if you close the app. Your draft below is intact — keep it open until saving works again.` + inline `Check again` | Session-save failure (cf. CLI warn-once-then-continue, `repl.ts:387-390`) |

### 5.3 Loading & transient status (S-23–S-28) + confirmations (S-48–S-52 listed in §5.5)

| ID | Exact string | Case |
|---|---|---|
| S-23 | `Loading threads…` | Reuses Verified shell string (`ui.ts:472`) |
| S-24 | `Loading agents…` | Reuses Verified shell string (`ui.ts:348`) |
| S-25 | `Starting…` | Task start (shell: “Starting task…”, tightened to the button context) |
| S-26 | `Stopping…` | Reuses Verified shell string (`ui.ts:716`) |
| S-27 | `Saving draft…` | Draft autosave in-flight (§2.9) |
| S-28 | `Draft saved on this device` | Draft autosave done (§2.9) |

Note on S-15/S-22 pattern: every error keeps user input (draft/file text) — silent loss is forbidden (interaction rules: forms keep input after error).

### 5.4 Notifications (S-29–S-35)

OS notification templates (title / body). Body placeholders resolved at send time; approval bodies never include secret values or full commands beyond the first line.

| ID | Title | Body template |
|---|---|---|
| S-29 | `Approval needed` | `<agent> is waiting: <action first line>. Open AgentStore to review it.` |
| S-30 | `Approval needed — high risk` | `<agent> is waiting to <action summary, plain words>. Nothing runs until you approve it. Open AgentStore to review.` |
| S-31 | `Run finished` | `<agent> finished in <thread title>: <one-line outcome>.` |
| S-32 | `Run failed` | `<agent>'s run didn't finish in <thread title>. Open the thread to see what happened.` |
| S-33 | `Run stopped` | `You stopped <agent>'s run in <thread title>. Partial output is kept.` |
| S-34 | `Changes ready to review` | `<count> file[s] changed in <thread title>. Review them in Changes before undoing anything.` |
| S-35 | `Queued message starting` | `Your queued message is now running in <thread title>.` |

Rules: notifications fire only for threads the user is not currently viewing/focused (in-app cards cover the focused case); approval notifications deep-link to the expanded card (§1.6). Bell/sound is opt-in (S-40; CLI bell is target/unbuilt, FEATURE-MATRIX 10.8 — Desktop must not claim a bell the OS settings disable).

### 5.5 Settings labels inventory + confirmations (S-36–S-52)

| ID | Exact label (+ help where shown) | Control / default |
|---|---|---|
| S-36 | Section `Approvals` — picker `Approval mode for new threads` (same 5 labels as §3) | Select / Ask before acting |
| S-37 | `Send message with Enter` — help: `Off (default): Enter starts a new line, Ctrl+↵ sends. On: Enter sends, Shift+Enter starts a new line.` | Toggle / Off (§2.1) |
| S-38 | `Notify me when approval is needed` | Toggle / On |
| S-39 | `Notify me when a run finishes or fails` | Toggle / On |
| S-40 | `Play a sound for approvals` — help: `Uses your system notification sound. Off is fully silent.` | Toggle / Off |
| S-41 | `Keyboard shortcuts` (+ button `View shortcuts`) | Opens §6 sheet (`?` key) |
| S-42 | `Appearance` — options `Follow system` / `Light` / `Dark` | Select / Follow system (dark-mode tokens unverified — §7) |
| S-43 | `Language` — value `English` (+ note `More languages aren't available yet.`) | Select (single option until i18n lands; web is English-only, Verified settings note) |
| S-44 | `Updates` — row `Check for updates automatically` | Toggle / On, with honest sub-line until an updater exists: `Updates aren't available in this build yet — this setting does nothing today.` (web toggle is likewise cosmetic today, Verified FEATURE-MATRIX 8.15 — Desktop must say so, not fake it) |
| S-45 | `Remembered approvals` (+ button `Manage…`) | Opens list of task/project-scoped rules (§1.4 sentences) each with `Revoke`. Empty state reuses S-04 voice: `Nothing is remembered right now. Approvals you save while working will appear here.` |
| S-46 | `Project trust` (+ button `Manage…`) | Per-project trusted/restricted list; toggling to restricted is immediate (§3 banner rules) |
| S-47 | `Check again` | Retry button (reuses Verified shell button, `ui.ts:42`) |
| S-48 | `Queued — sends when the current run finishes. It hasn't started anything yet.` | Queue toast (§2.7) |
| S-49 | `Steered: stopped the previous run and started your message. The stopped run's output is kept above.` | Steer confirmation line (§2.7) |
| S-50 | `Approved for this task: <scope sentence short>. It'll ask again in a new task.` | Task-scope toast (§1.4) |
| S-51 | `Approved for this project: <scope sentence short>. Saved in .agentstore/trust.json — revoke anytime in Settings → Remembered approvals.` | Project-scope toast (§1.4) |
| S-52 | `Mode changed to <label>.` (+ mid-approval suffix from §3 rule 3 when pending) | Mode-switch toast |

---

## 6. Keyboard shortcut map + conflict analysis

### 6.1 Desktop global (in-app, Electron shell)

Minimal by design: every global is a chord (`Cmd/Ctrl+…`) so it can never fire while typing prose. Single letters exist **only** inside the approval card (§1.5) — never globally.

| Shortcut | Action | Notes |
|---|---|---|
| `Cmd/Ctrl+K` | Open command palette | Matches web palette (Verified FEATURE-MATRIX 8.21); Electron/browser-safe to claim |
| `Cmd/Ctrl+N` | New thread | Intercepted (see conflicts) |
| `Cmd/Ctrl+Shift+N` | New window | Reserved platform behaviour, not claimed by composer |
| `Cmd/Ctrl+.` | Stop current run (when running) | macOS convention; no browser clash |
| `Cmd/Ctrl+,` | Open Settings | Platform-standard on macOS; on Windows routes to Settings page |
| `Cmd/Ctrl+/` | Focus composer | `/` alone types a slash command — chord is unambiguous |
| `?` (Shift `/`, not while typing) | Shortcuts sheet (S-41) | Also `Cmd/Ctrl+/`’s cousin — both open help in different contexts; sheet documents both |
| `Cmd/Ctrl+Enter` | Send / queue (§2) | Default send chord (D3) |
| `Esc` | Ladder §2.6: menu → edit-cancel → blur. Never stops a run, never decides an approval alone | — |

### 6.2 In-app contextual

| Context | Keys |
|---|---|
| Approval card | `Y` once · `N` deny · `T` task · `P` project · `E` edit · `?` help · `Enter` deny · `Space` activate focused · `Tab` move (full map §1.5) |
| Composer | `Enter` newline (default) · `Cmd/Ctrl+Enter` send/queue · `Shift+Enter` newline (Enter-send mode) · `↑/↓` history at first line · `↑/↓` menu nav when menu open · `Tab` accept completion · `Esc` menu ladder |
| Approval editor | `Cmd/Ctrl+Enter` re-render edited card · `Esc` cancel edit · `Enter` newline (§1.8) |
| Changes panel | `U` undo… (only with panel focused, opens §4.3 confirm — never undoes directly) · `Esc` close diff |
| Palette | `↑/↓` navigate · `Enter` run · `Esc` close + return focus to prior element (web palette precedent, Verified FEATURE-MATRIX 8.21) |

### 6.3 Conflict analysis vs Electron / browser defaults

| Shortcut | Electron/browser default | Decision | Risk if unhandled |
|---|---|---|---|
| `Cmd/Ctrl+R` | Reload renderer | **Reserve** (do not remap). AgentStore adds no reload shortcut; reload during a run is a user footgun the OS owns | Remapping breaks platform habit + hides renderer crashes |
| `Cmd/Ctrl+W` | Close window/tab | **Reserve.** Closing mid-run must follow the shell’s own close-confirm (unsaved draft + running run), not a shortcut feature | Silent run loss on muscle-memory close |
| `Cmd/Ctrl+T` | New tab | **Reserve / unused** (single-window thread model, §8.3 target) | Fake tab semantics over a thread list |
| `Cmd/Ctrl+N` | New window (browser) | **Intercept → New thread.** Justified: threads are the primary object (FEATURE-MATRIX §4.1); new *window* remains `Cmd/Ctrl+Shift+N`. Document in shortcuts sheet | Two “new” concepts colliding silently |
| `Cmd/Ctrl+P` | Print | **Reserve.** No print surface in v1 chat UI | Claiming it for palette would break print habit + OS help |
| `Cmd/Ctrl+K` | (browser: search field) | **Claim → palette.** No Electron clash; matches shipped web behaviour | Low — consistent cross-surface |
| `Cmd/Ctrl+Shift+I/J/C` | DevTools | **Reserve.** Never block diagnostics | Blocking devtools during incident response |
| `F11` | Fullscreen | **Reserve.** Composer must survive fullscreen expander | Layout breakage if claimed |
| `Ctrl/Cmd + = / − / 0` | Zoom in/out/reset | **Reserve.** Accessibility requirement outranks app keys | WCAG failure if blocked |
| `Alt+Space` (Win) / `Cmd+Space` (macOS) | System menu / Spotlight | **Never claim.** OS-owned | Unrecoverable UX conflict |
| `Enter` (approval/editor) | Activates focused button / submits | **Intercepted per D2/§1.8** with visible hint; `Space` remains the button activator | The one intentional platform deviation — justified by Verified CLI fail-closed semantics; mitigated by hint line + focus landing on Deny/card, never Approve (medium+) |
| `Y/N/T/P/E` letters | Type text (composer) | **Guarded:** fire only with approval pending + focus in card (§1.5 guards) | Typing “happy” approving/denying — catastrophic; guard is binding + test-required |
| `?` = Shift+`/` | Types `?` | Guarded (not while typing in any field); layout-variant (AZERTY etc.) — also offered as `Cmd/Ctrl+/` focus-composer opens the same sheet from settings | Dead key on some layouts if `?`-only |

---

## 7. Unresolved / open decisions

1. **Edit-then-approve (`E`) is unbuilt in CLI** (Verified: no `e` key, `repl.ts`). §1.8 is target design; if the rebuild cannot re-bind edited actions server-side, ship without `Edit…` rather than with a fake editor.
2. **Queue semantics are target/unbuilt** (Verified session-model:69; FEATURE-MATRIX 4.11). §2.7 Queue copy assumes hostd queue lands; fallback = Steer-only with the verified honest label.
3. **`cwd` / agent profile on approval cards** are not in `ApprovalRequestView` today (Verified fields §1.1). Desktop sourcing (session cwd/entry) is Inferred; omit-never-fake rule stands until the view carries them.
4. **Attachment allow-list + true upload** are product-open (Verified gap: names-only on web, 4.3c). Limits in §2.4 (5 files / 10 MB / 25 MB) are Inferred proposals needing owner sign-off; the §5 rejection strings are ready either way.
5. **Dark mode tokens unverified** (S-42): current shell is light-only (`ui.ts` CSS). Palette/risk-dot colours must be re-checked at AA in dark before enabling the option.
6. **Kill-switch / device-revoked / sandbox-unavailable enforcement** (S-10–S-12): copy is ready, but local propagation is Verified missing (C-7 “a revoked workspace still pairs and proxies”, FEATURE-MATRIX C-7; C-2 registry missing). Do not wire these strings to fake states.
7. **Paste-collapse thresholds** (2,000 chars / 20 lines, §2.3) and draft debounce (~500ms, §2.9) are Inferred starting points for usability testing, not measured values.
8. **Approval expiry duration** (S-16 trigger) lives in the kernel, not this spec; Desktop copy is ready for any TTL.

---

*End of spec. §§1–4 and §6 contain additional inline strings beyond the §5 deck; the §5 count (52) covers §5 entries S-01–S-52 only.*
