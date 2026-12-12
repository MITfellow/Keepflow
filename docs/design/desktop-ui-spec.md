# Desktop UI spec — AgentStore Desktop shell (design authority, v1)

- **Status:** spec only. No code in this document. The chat-UI builder and the
  coordinator converge to this file; where the builder's implementation and this
  spec disagree, this spec wins unless the coordinator records an exception here.
- **Snapshot basis (Verified, 2026-12-12):** `services/local-core/src/ui.ts`
  (782 lines, `SHELL_HTML`/`APP_CSS`/`APP_JS` string constants, no chat UI yet),
  `services/local-core/src/server.ts` routes including the newly landed chat
  routes (`server.ts:725-828`), `services/local-core/src/chat.ts:1-95` (frozen
  harness protocol), `apps/desktop/src/main.ts` + `lib.ts` (Electron bounds and
  menu accelerators), `docs/clients/session-model.md`, `docs/clients/FEATURE-MATRIX.md`
  §8/§10 rows, ADR-0021 (local permission taxonomy), ADR-0022 (Electron shell).
  Live check: `GET http://127.0.0.1:4317/` returned 200 with the same pre-chat
  shell text as `ui.ts` on disk (**Verified** by read-only fetch).
- **Labels:** **Verified** = read in code or fetched/measured today.
  **Inferred** = follows from cited code. **Unknown** = not established; stated
  as unresolved, never papered over.
- **One-sentence principle:** calm, precise, trustworthy — the user always sees
  where the agent runs, what it may touch, and what it just did.

## 0. Ground truth the spec builds on

| Fact | Evidence |
|---|---|
| Current shell is one scrolling page: brand header, status panel, not-paired panel, catalog/local lists, one-shot task form + output, threads list + transcript, fine print | `ui.ts:25-116` (**Verified**) |
| No sidebar, no tabs, no destination navigation | `ui.ts:25-28` header is brand only; FEATURE-MATRIX §8.1/8.2 "missing" (`FEATURE-MATRIX.md:98-99`) (**Verified**) |
| Chat API exists server-side but has no UI: create/list/events/messages/approve/stop/undo/detail/delete | `server.ts:725-828`; live HTML contains no chat section (**Verified**) |
| Chat events: `started`, `line`, `approval{approvalId,title,detail,risk,scopes[]}`, `result`, `undo`, `stopped`, `mode`, `error` | `chat.ts:12-17` (**Verified**) |
| Approval decisions on the wire: `once \| deny \| task \| project` | `chat.ts:18-20,70-71` (**Verified**) |
| Chat caps: max 3 live chats retained, 1000 events/chat, message ≤10,000 chars, status `starting\|ready\|running\|error` | `chat.ts:59-66,73` (**Verified**) |
| Sending a message while a turn runs is refused (busy), not queued | `chat.ts:447-459` (409 busy) (**Verified**) |
| Modes: `plan, ask, edit, auto, restricted` | `tasks.ts:46`; labels in `ui.ts:81-85` (**Verified**) |
| Threads (persisted sessions) are readable without pairing; catalog needs pairing + policy gate | `ui.ts:763-766`; `server.ts:1047-1052` (**Verified**) |
| `/v1/status` exposes `policy`, `device`, `chat.active`, `tasks.running` — none rendered today | `server.ts:603-614` vs `ui.ts:36-41` (**Verified**) |
| Electron default window 1280×820, minimum 900×600; menu actions `new-chat` (Ctrl+Shift+O) and `focus-composer` (Ctrl+L) are posted to the page | `apps/desktop/src/lib.ts:334-339`, `main.ts:246-255` (**Verified**) |
| All agent/catalog text must render via `textContent`, never `innerHTML` | `ui.ts:10-13` header contract (**Verified**) |
| Brief F §8 destinations were Threads/Agents/Store/Automations/Settings; this spec's five tabs (Chat/Threads/Agents/Tasks/Settings) supersede that set for v1 — Store and Automations have no tab in v1 | FEATURE-MATRIX §8.1 (`:98`) vs tasking for this spec (**Inferred** reconciliation; coordinator to confirm — see §7) |

## 1. Token system (Desktop shell, light)

### 1.1 Colors

"Weak" tokens already in `APP_CSS` (`ui.ts:122-132`) are kept where they pass;
semantic additions are **proposed** (builder adds, coordinator approves values).

| Token | Value | Source | Use |
|---|---|---|---|
| `--ink` | `#1d1d1f` | current | body/heading text, primary-button fill, user-message text |
| `--paper` | `#ffffff` | current | page panels, main background, inputs |
| `--inset` | `#f5f5f7` | current | app background behind panels, sidebar fill, code fill, user bubble |
| `--muted` | `#515154` | current | secondary text only (never interactive affordance alone) |
| `--accent` | `#0066cc` | current | links, selected-tab underline/text, focus ring |
| `--accent-hover` | `#004f9f` | current | link hover, selected text on tint |
| `--accent-soft` | `#e8f1fb` | **proposed** | selected thread row, info notice tint |
| `--border` | `#d2d2d7` | current | **decorative hairlines only** (panels, dividers, code) — never the sole boundary of an interactive element (see §1.5) |
| `--border-strong` | `#86868b` | current | input/control boundaries, chip outlines |
| `--danger-ink` | `#b3261e` | **proposed** | error text on `--paper`; deny-button text |
| `--danger-ink-strong` | `#8c1d18` | **proposed** | error text on `--danger-bg` |
| `--danger-bg` | `#fdecea` | **proposed** | error/denied notice tint |
| `--success-ink` | `#146c2e` | **proposed** | success text/chip on paper or `--success-bg` |
| `--success-bg` | `#e6f4ea` | **proposed** | resolved/approved notice tint |
| `--warn-ink` | `#7a4a00` | **proposed** | warning text on paper or `--warn-bg` |
| `--warn-bg` | `#fdf3e3` | **proposed** | pending-approval tint (the one amber exception) |
| `--disabled` | `#6e6e73` | **proposed** | disabled text; **no rule exists today** (Verified: no `:disabled` in `ui.ts:122-275`) |
| `--user-bubble` | `#ececf1` | **proposed** | user chat bubble fill (= `--inset` darkened one step so bubble ≠ page) |

**Dark mode: honest gap (Verified).** Current CSS has no `prefers-color-scheme`
block (`ui.ts:122-275` read in full). This spec defines **light only**. Do not
ship an inverted dark theme by flipping tokens without re-measuring every
pairing in §1.5; a dark palette is **Unknown/unresolved (§7)**, and until it
lands the shell must render light under OS dark mode (no `color-scheme: dark`
claim). The web design principles require both themes AA (`docs/design/00-principles.md:57`)
— Desktop v1 knowingly defers that; recorded, not hidden.

### 1.2 Type roles (from current CSS, snapped)

System stack only, no webfont (`ui.ts:140`): `-apple-system, BlinkMacSystemFont,
"SF Pro Text", "Segoe UI", system-ui, Helvetica, Arial, sans-serif`.
Monospace for raw lines/diffs/commands: `ui-monospace, "SF Mono", Menlo, Consolas, monospace` (`ui.ts:223`).

| Role | Size / line-height / weight | Current anchor |
|---|---|---|
| Display (page h1) | 30px/1.2, −0.01em (40px ≥768px today) | `ui.ts:160,269` |
| Screen title (tab h2) | 23px/1.25, 600 | snapped from h2 1.15rem→ use 1.25rem for screens |
| Panel title (h3) | 18px/1.35, 600 | new role; today h2 is 18px (`ui.ts:161`) |
| Body | 16px/1.55 | `ui.ts:141-142` |
| Body-small / fine print | 15px/1.5 | `ui.ts:263` (0.9375rem) |
| Meta (timestamps, paths, chips) | 14px/1.45 | `ui.ts:181,201,224,236` |
| Mono line (tool output, diff) | 14px/1.5, pre-wrap | `ui.ts:219-227` |
| Button/label | 16px/1.3, 600 for labels | `ui.ts:204,246-248` |

Rules: body never below 15px; 14px meta only for secondary facts; headings
sentence case; no tracked ALL-CAPS eyebrows.

### 1.3 Spacing, radius, elevation

- **Spacing:** 4/8 scale — `--space-1:4px, -2:8, -3:12, -4:16, -6:24, -8:32`.
  Anchors today: panel padding 20px (`ui.ts:169`), field gap 16px (`:203`),
  list-row padding 10px vertical (`:179`). Panel padding snaps to 16 (mobile) / 24 (≥1100px).
- **Radius:** `--radius-panel:12px` (current `:168`), `--radius-control:10px`
  (buttons `:243`), `--radius-input:8px` (`:212`), `--radius-code:6px` (`:258`),
  `--radius-pill:999px` (chips `:235`), `--radius-bubble:18px` (chat bubbles, **proposed**).
- **Elevation: none.** Separation is 1px borders + surface steps (paper on
  inset). The single allowed exception is the floating right-panel overlay at
  900–1279px and popovers/menus, which may use one shadow token
  (`0 8px 32px rgb(0 0 0 / 12%)`, **proposed**) — never on static panels/cards.
- **Measure:** chat column max 46rem; prose/settings max 44rem (current
  `--measure:44rem`, `ui.ts:131,158`). Sidebar fixed (§2); main never stretches text past measure.

### 1.4 Motion and focus

- **Streaming:** tokens append; no per-token animation. New message may fade
  in over 120ms opacity-only. Auto-scroll only if the reader is already at the
  bottom (§3, chat message). No typing-dot theatre; the status line text is the
  progress signal ("Running…", `ui.ts:93`).
- **Panel toggles** (right panel, drawer, menus): 160ms opacity + ≤4px
  translate, ease-out. Nothing essential moves slower than 300ms.
- **Reduced motion (mandatory):** `@media (prefers-reduced-motion: reduce)`
  disables all transitions/animations and smooth scrolling. Current CSS only
  forces `scroll-behavior:auto` (`ui.ts:272-274`) — builder must extend it to
  the new transitions (there are none to suppress today, **Verified**).
- **Focus ring (spec):** `:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }`
  for **every** interactive element (already the global rule, `ui.ts:253` —
  keep, do not scope it away). Ring must remain visible on paper, inset,
  accent-soft, warn/danger tints (measured §1.5). Never `outline:none` without
  an equal replacement. Focus is never moved on streaming updates; it moves
  only on user action, approval arrival (§3), or view change (to the screen h2,
  `tabindex="-1"`).

### 1.5 Contrast — measured 2026-12-12

Method: WCAG 2.x relative-luminance formula, computed with a Python inline
script over the hex values below (same run that produced this table).
Thresholds: AA normal text ≥4.5:1, AA large text (≥24px, or ≥19px bold) ≥3:1,
non-text UI/focus ≥3:1.

| Pairing (fg on bg) | Ratio | Verdict |
|---|---:|---|
| `--ink` on `--paper` | 16.83 | PASS (all text) |
| `--ink` on `--inset` | 15.46 | PASS |
| `--muted` on `--paper` | 7.91 | PASS |
| `--muted` on `--inset` | 7.26 | PASS |
| `--muted` on `--user-bubble #ececf1` | 6.72 | PASS |
| `--ink` on `--user-bubble` | 14.29 | PASS |
| `--accent` on `--paper` | 5.57 | PASS text + non-text |
| `--accent` on `--inset` | 5.11 | PASS |
| `--accent-hover` on `--paper` | 8.02 | PASS |
| paper text on `--ink` (primary button) | 16.83 | PASS |
| `--ink` on `--accent-soft` (selected row) | 14.75 | PASS |
| `--muted` on `--accent-soft` | 6.93 | PASS |
| `--accent-hover` on `--accent-soft` | 7.03 | PASS |
| `--danger-ink #b3261e` on `--paper` | 6.54 | PASS |
| `--danger-ink` on `--danger-bg #fdecea` | 5.72 | PASS (text) |
| `--danger-ink-strong #8c1d18` on `--danger-bg` | 7.97 | PASS (headings) |
| `--ink` on `--danger-bg` | 14.72 | PASS |
| `--success-ink #146c2e` on `--paper` | 6.53 | PASS |
| `--success-ink` on `--success-bg #e6f4ea` | 5.75 | PASS |
| `--warn-ink #7a4a00` on `--paper` | 7.48 | PASS |
| `--warn-ink` on `--warn-bg #fdf3e3` | 6.81 | PASS |
| `--ink` on `--warn-bg` | 15.31 | PASS |
| `--disabled #6e6e73` on `--paper` | 5.07 | PASS (exempt category, passes anyway) |
| `--disabled` on `--inset` | 4.66 | PASS |
| focus `--accent` on `--paper` / `--inset` / `--danger-bg` | 5.57 / 5.11 / 4.87 | PASS non-text (≥3:1) |
| `--border-strong #86868b` on `--paper` | 3.62 | PASS non-text only — **FAIL as text, never use for text** |
| `--border #d2d2d7` on `--paper` | 1.51 | **FAIL non-text (3:1)** — decorative only |
| `--border` on `--inset` | 1.38 | **FAIL non-text** — decorative only |

**Contrast failures found in the current shell:** exactly one class —
`--border` used as a visible boundary (panel edges `ui.ts:167`, list dividers
`:179`, code `257`). It is acceptable only where losing it loses nothing
(divider between already-separated rows). It must never be the sole cue for a
control boundary, selection, or grouping that carries meaning; those use
`--border-strong` or surface steps. No current *text* pairing fails AA
(**Verified** by measurement above). Two unmeasured-by-default areas the
builder must fix by token, not by UA default: disabled text (no rule today)
and input placeholder (no `::placeholder` rule today — UA default is
**Unknown** ratio; spec sets placeholder to `--muted`, 7.91 on paper).

## 2. Layout

Electron window: default 1280×820, minimum 900×600 (**Verified**,
`apps/desktop/src/lib.ts:334-339`). Below 900px the app exists only as the
browser-served companion over loopback HTTP (ADR-0017/0022), so 768 and 375
layouts are browser modes, not Electron sizes.

Breakpoints (spec): **≥1100** full three-column-capable; **900–1099** compact
Electron band; **≤899 browser** single column with drawer; **≤560** small-phone
trim. The existing 768px query (`ui.ts:267`) is replaced by these.

### 2.1 Window 1280 (≥1100)

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Brand  [Chat][Threads][Agents][Tasks][Settings]        ● status short    │  header 52px, tabs = primary nav
├──────────────┬────────────────────────────────────────────┬──────────────┤
│ SIDEBAR 280  │ MAIN (chat column ≤46rem, centered)        │ RIGHT 320    │
│ [New chat]   │  Thread title · agent · mode · place       │ (optional)   │
│ ── Chats ──  │  ┌──────────────────────────────────────┐  │ Changes      │
│ ▸ chat row   │  │ messages (scroll area)               │  │ Approvals    │
│ ▸ chat row   │  │                                      │  │ Details      │
│ ── Threads ──│  └──────────────────────────────────────┘  │              │
│ ▸ thread row │  [approval card when pending]              │              │
│ …            │  ┌──────────────────────────────────────┐  │              │
│ footer:      │  │ Composer                             │  │              │
│ pair status  │  └──────────────────────────────────────┘  └──────────────┘
└──────────────┴────────────────────────────────────────────┴──────────────┘
```

- Sidebar 280px fixed, `--inset` fill, right hairline `border-strong` at 40%
  opacity is **not** allowed (token opacity games break §1.5) — use `--border`
  here because separation is also carried by the surface step paper-vs-inset.
- Right panel 320px, `--paper`, toggled by "Changes"/details affordance in the
  chat header; closed by default. Never squeezes the chat column below 34rem;
  if it would, it overlays (next band rule).
- Header: brand left, five destination tabs center-left (current position of
  `.site-header`, `ui.ts:145-153`), one-line connection summary right
  ("Paired · Cloud reachable" / "Not paired" / policy-short text). The h1
  marketing intro (`ui.ts:30-31`) does not survive into tabbed screens.

### 2.2 Compact band 900–1099 (Electron minimum zone)

```text
┌──────────────────────────────────────────────────────────────┐
│ Brand [Chat][Threads][Agents][Tasks][Settings]    ● status   │
├────┬─────────────────────────────────────────────────────────┤
│ 68 │ MAIN full width · chat column ≤46rem centered           │
│icon│ approval card full column width                         │
│rail│ composer full width                                     │
└────┴─────────────────────────────────────────────────────────┘
   right panel → overlay sheet from right (320px, shadow allowed)
```

- Sidebar collapses to a 68px icon rail: New chat button, section glyphs,
  thread rows become title-only truncated rows with `aria-label` carrying the
  full row text (project · date · count). Labels hidden visually, never
  removed from the accessibility tree.
- Right panel becomes an overlay sheet (Esc closes, focus returns to toggle).
- Composer control row wraps (§3) instead of shrinking targets below 44px.

### 2.3 Browser 768 and 375

```text
768:                                   375:
┌──────────────────────────────┐       ┌────────────────────┐
│ ☰ Brand  ● status            │       │ ☰ Brand  ●         │
│ [Chat][Threads][Agents]…     │       │ [Chat][Threads]…   │ ← tab strip scrolls x
├──────────────────────────────┤       ├────────────────────┤
│ single column, measure 44rem │       │ single column      │
│ composer stacked controls    │       │ composer stacked   │
└──────────────────────────────┘       └────────────────────┘
  sidebar = drawer overlay (☰)           sidebar = drawer overlay
```

- ≤899: sidebar hidden; ☰ button (44px) opens it as a left drawer overlay
  (scrim, Esc, focus trap-lite: focus in, return on close).
- Header tabs become a horizontally scrollable strip (no wrapping, no hidden
  tab — scroll affordance is the strip itself; active tab scrolled into view).
- 375: composer secondary row wraps to two lines max; agent/mode pickers
  remain ≥44px tall; approval buttons stack full-width (Deny last in DOM
  order? No — Deny first for keyboard-Esc path, see §3; visual order Allow…
  then Deny, tab order Deny first is forbidden confusion: tab order = visual
  order, initial focus = Deny, Enter = deny).

### 2.4 Composer anatomy (all widths)

```text
┌────────────────────────────────────────────────────────────────┐
│ [Agent: <select/combobox ▾>] [Mode: <select ▾>] [Attach 📎*]    │ row 1 controls (≥44px)
│ ┌────────────────────────────────────────────────────────────┐ │
│ │ Message the agent…                              [Send ↑]   │ textarea grows 1→6 rows
│ └────────────────────────────────────────────────────────────┘ │
│ Ask mode: reads files, asks before shell (§1 copy)   0/10,000   │ row 3 hints, 14px muted
└────────────────────────────────────────────────────────────────┘
   * Attach disabled in v1 — see §3 composer states.
   While running: [Send] → [Stop] + disabled-send reason line (§3).
```

## 3. Component inventory

General state rule: every interactive component defines **default, hover
(pointer only), focus-visible (§1.4 ring), active/selected, disabled, loading**
where applicable; every data component defines **empty, loading, error**.
Color never carries meaning alone (text/icon/border-weight always accompany).

### 3.1 Sidebar thread row (`.thread-row`)

Today's `.session-open` button (`ui.ts:183-196`) becomes the row.

- Anatomy: title (16px, 1 line, ellipsis), meta line 14px muted
  (`project · date · N messages`, as today `ui.ts:494-503`), status chip if
  archived/running/error.
- States: default; hover `--inset`→paper step + (sidebar on inset, so paper
  fill); selected `--accent-soft` fill + 3px left accent bar + `aria-current`;
  focus ring; loading skeleton row (reserved height, no shift); empty sidebar
  shows "No chats yet" + New chat button.
- Click opens in main; the row is a `<button>` (today's pattern kept).
  Archived rows get chip text "Archived", never `[archived]` brackets (`ui.ts:499` today).

### 3.2 Chat message

Four kinds, all `textContent`-rendered (`ui.ts:10`), `pre-wrap`, `overflow-wrap:anywhere`:

| Kind | Treatment | States |
|---|---|---|
| User | right-aligned bubble `--user-bubble`, radius 18, max 80% column; label none (position carries it), `aria-label` via visually-hidden "You:" prefix | sending (muted + "Sending…"), sent, failed (danger border + "Not sent — Retry" text link, text preserved) |
| Assistant | paper, full column width, no bubble; role label 14px muted "Agent" + agent name above first message of a run | streaming (caret-less, status line updates), complete, truncated note (§4) |
| System / notice | centered 14px muted line with hairlines, e.g. mode change, "Earlier output was dropped…" (`ui.ts:95` copy kept) | none interactive |
| Tool line | mono 14px block on `--inset`, command/output verbatim; long lines wrap; collapsible after 12 lines ("Show all N lines" button) | running (spinner replaced by text "Running…"), failed = danger-ink left bar + "Failed" text |

- Scroll: autoscroll **only** when already within 48px of bottom; a
  "Jump to latest" button appears otherwise. Streaming never yanks scroll.
- Live regions: messages container `aria-live="off"`; a single polite status
  line announces run start/end and approval arrival only (today's pattern
  `ui.ts:93`). Streaming tokens are never announced.
- Long content: cap rendered lines per message with the existing truncation
  note idiom (`ui.ts:95,109`); full record stays in the session store — say so.

### 3.3 Approval card (the trust component)

Rendered from `{type:"approval", approvalId, title, detail, risk, scopes[]}`
(`chat.ts:14`). One card, inline in the transcript at the point of block,
plus a count badge on the Chat tab/sidebar while pending.

```text
┌──────────────────────────────────────────────────────────────┐
│ ⚠ Allow this?  ── text label, never icon-only                │ warn-bg tint, warn-ink title
│ <title from harness>                                         │
│ <detail: exact command / paths — mono, verbatim>             │
│ Risk: <risk word> · Scope: <plain scope string, §3.7>        │
│ [Allow once] [Allow for this chat] [Allow in this project]   │ only scopes offered
│ [Don't allow]                                                │
└──────────────────────────────────────────────────────────────┘
```

- **Pending:** `--warn-bg` fill, 1px `--warn-ink` border (meaningful boundary →
  strong token rule satisfied by ink-on-tint 6.81). **Initial focus = "Don't
  allow"**; Enter activates deny (mirrors CLI Enter/EOF = deny,
  FEATURE-MATRIX addendum `:195`). Esc = deny only when the run is parked
  waiting (never mid-typing in composer).
- **Submitting:** all four buttons disabled, card text "Sending your answer…",
  focus held on card.
- **Resolved:** card collapses to one line — "Allowed once — <title>" with
  `--success-ink` on `--success-bg` chip, or "Not allowed — <title>" muted with
  danger-ink text. Buttons removed from tab order.
- **Denied-by-policy / unknown_scope:** if the harness answers
  `unknown_scope` (`chat.ts:18-20`), card shows inline error
  "That choice isn't available for this action. Choose “Allow once” or “Don't allow”."
  and re-enables the valid buttons. Deny is also the forced outcome in
  plan/restricted framings — copy from §3.7, card still renders the request
  (never silently vanish it).
- Copy rules: buttons name the outcome; scope line uses ADR-0021 plain
  strings (§3.7) verbatim, plus the exact detail mono block. No "risk score"
  numbers — the harness `risk` field renders as its word(s) only (**Unknown**
  vocabulary; builder must not invent levels beyond what arrives).

### 3.4 Composer

Controls: **Agent picker** (select; options = local projects from
`/v1/local-agents` + catalog names — see unresolved §7 on entry mapping),
**Mode picker** (5 modes, §3.7 labels), **Attach** (disabled in v1 with
reason text "Attachments aren't available in this version yet" on focus/hover
description — FEATURE-MATRIX 4.3c name-only stub must not repeat),
**Send** (primary, ink fill), **Stop** (appears while running),
textarea (Enter = send, Shift+Enter = newline, announced in hint line).

| State | Send | Stop | Textarea/hint |
|---|---|---|---|
| Empty | disabled (`--disabled` text on inset button fill) | hidden | hint: mode gloss (§3.7) |
| Typing | enabled | hidden | counter `n/10,000` at >9,000 chars (14px danger-ink past cap, server cap `chat.ts:61`) |
| Starting chat | disabled, label "Starting…" | disabled | "Starting chat…" status line |
| Running | **disabled** + reason "Agent is working — Stop to send a new message" (busy is server truth, `chat.ts:447-459`; **no queue claim**) | enabled, label "Stop" | editable; send attempt preserves text + inline busy error |
| Stopping | disabled | disabled, label "Stopping…" | returns to idle on `stopped` event |
| Error (create failed, e.g. CLI unavailable) | enabled | hidden | inline danger error + what to do ("Check that the agent is installed, then try again"), input preserved |

Steer semantics (v1): not a button. While running, the only honest steer is
Stop → new message, labelled as such (session-model `:69`: "steer = stop + new
task (labelled)"). If the builder adds a true steer/queue, it needs a server
contract first — **Unknown** today; spec forbids a fake queued chip.
Menu actions must be wired: `new-chat` → new chat + focus textarea;
`focus-composer` → focus textarea (`main.ts:246-255`, **Verified** accelerators).

### 3.5 Diff / change row (right panel "Changes")

One row per journaled file change; requires File Journal data
(`result.journal`, `chat.ts:15`; counts already surfaced at `ui.ts:562-564`).

- Anatomy: file path (mono 14px, truncated middle), `+N −M` mono counts,
  status word ("Changed"), expand → before/after diff lines (additions
  `--success-bg` row tint + "+" prefix; deletions `--danger-bg` + "−" prefix;
  text is `--ink` in both, 14.72/14.82 — verified pairings §1.5).
- States: pending-write (muted "Writing…"), done, undone (chip "Undone",
  row muted but readable), undo-failed (danger text + reason, row stays).
  **Undo** button per run/group ("Undo these changes") with confirm naming the
  file count; success copies result of `{type:"undo"}` event (`chat.ts:16`).
- Empty: "No file changes yet. Changes the agent makes will appear here."
  If journal data is absent for a run, the row set says "Change history isn't
  available for this run" — never an empty list pretending nothing changed.
  (Journal backend completeness is **Unknown** in this pass; §7.)

### 3.6 Settings rows

Label-left/control-right rows on paper, hairline dividers, 44px min height;
each row: title 16px 600, description 14px muted one sentence, control right.

- Connection block: Pairing / Cloud reachable / Cloud address / Local agent
  projects (today's facts `ui.ts:36-41`) **plus** Policy state and Device state
  from `/v1/status` (`server.ts:609-610`) — values: `ok|kill_switch|expired|unknown`,
  device `registered|unregistered|registration_failed`, shown in plain words
  ("This device was revoked by its owner" for revoked, mirroring
  `server.ts:1003` copy) with `Check again` button (§4 Settings).
- Appearance row: "Appearance — Light (Dark isn't available in this version)"
  with disabled control; honest, not a fake toggle (§1.1 gap).
- Keyboard shortcuts row: static list (Ctrl+Shift+O new chat, Ctrl+L composer,
  Enter send, Shift+Enter newline, Esc close panel/drawer).
- Rows for account/models/notifications: only render when a backend exists;
  today **missing** per FEATURE-MATRIX 8.13/8.14 — spec forbids decorative
  toggles wired to nothing.

### 3.7 Copy rules (plain language; ADR-0021 is the authority)

Scope strings — use verbatim from ADR-0021 (`docs/adr/ADR-0021-local-permission-taxonomy.md:16-28`):

| Scope | UI string |
|---|---|
| `fs.read` | "Can read files in the folders you choose" |
| `fs.write` | "Can change files in the project folder" |
| `fs.delete` | "Can delete files — asks you first, recorded in the journal" |
| `shell.exec` | "Can run commands you approve" |
| `process.manage` | "Can start and stop programs it started" |
| `git.read` | "Can inspect repository history and status" |
| `git.write` | "Can stage and commit in this repository — pushing asks" |
| `clipboard.*` | "Can read/write the clipboard when you paste or approve" |
| `screen.capture` | "Can take screenshots when you approve each one" |
| `app.control` | "Can control other apps on this device" |
| `network.local` | "Can reach services on your local network" |

Protected paths (credentials, `.env*`, SSH keys…) are never listed as
grantable; approval detail for them must say "Protected location — this needs
your approval every time" (ADR-0021 rule 2, `:33`). Narrowest remember-scope
only: approval offers at most the scopes the harness sent; UI labels map wire
decisions as `once`→"Allow once", `deny`→"Don't allow", `task`→"Allow for
this chat", `project`→"Allow in this project" (**spec decision**, wire values
Verified `chat.ts:70`).

Mode labels (keep today's five, `ui.ts:81-85`) each gain a one-line gloss in
the hint row, from ADR-0021 rule 3 (`:34`): Plan first = "Reads only, then
makes a plan"; Ask before acting = "Asks before actions that need permission";
Edit files automatically = "Can change files in the project folder; asks for
the rest"; Work on its own = "Follows your rules; still asks for high-risk
actions"; Restricted = "Read-only, no commands — for projects you don't trust yet".
Errors: what happened + what to do next, no raw codes in primary text (codes
may sit in a mono "Technical details" line), never blame, never apologize.
Where-it-runs is always visible: chat header shows "On this device" (local
chat, `chat.ts` harness child) vs catalog/cloud context distinctly.

### 3.8 Primitives: toggle / select / input / button / chip / badge

| Primitive | Spec |
|---|---|
| Button primary | ink fill, paper text (16.83), radius 10, min-h 44, pad 8×16 (today `:240-249`); hover `--inset`→keep ink fill + underline? No: hover lightens to `#2c2c2e`-equivalent is a new unmeasured token — spec: hover keeps fill, adds 2px offset shadow-free ring via `--border-strong` outline; simpler: hover = `--accent-hover` text links only. Primary hover: fill stays, `text-decoration:none`, cursor pointer. (Builder picks the measured-safe option; any new hex must enter §1.5 table.) |
| Button secondary | paper fill, ink text, 1px `--ink` border (today); hover `--inset` fill |
| Button danger-ghost | paper fill, `--danger-ink` text + border (6.54); used for Deny/Undo |
| Button disabled | `--inset` fill, `--disabled` text (4.66), `--border` border; `disabled` attr + `aria-disabled` not both |
| Select/input/textarea | today's field spec (`ui.ts:205-217`): 1px `--border-strong` (3.62 non-text PASS), radius 8, min-h 44; error state: `--danger-ink` border 2px + error text below (never color alone); placeholder `--muted` |
| Toggle (switch) | 44px target, knob travel 16px/140ms, off = `--border-strong` track, on = `--ink` track with paper knob; `role="switch"` + `aria-checked`; reduced-motion: instant |
| Chip (status) | pill, 1px `--border-strong`, 14px ink text (today `:230-238`); variant tints use §1.5 ink pairs (success/warn/danger) with the word always present |
| Badge (pending count) | small pill on tab/sidebar, `--warn-ink` on `--warn-bg` (6.81), number `aria-label="2 approvals waiting"` on parent |
| Focus | §1.4 ring on all of the above, no exceptions |

Loading for buttons: label swaps to verb-ing form + `disabled` ("Starting…",
today's pattern `ui.ts:696,716`), never a spinner-only button. Empty/error
states use §4 copy patterns, not illustrations.

## 4. Screen specs (Chat / Threads / Agents / Tasks / Settings)

Common: header tabs (§2) with `aria-current="page"` on the active destination;
one primary action per screen; every screen handles loading/empty/error/
offline explicitly (FEATURE-MATRIX 8.19 partial — this spec closes the design side).

### 4.1 Chat (default tab)
- Hierarchy: thread title + agent/mode/place line → scrollable messages →
  approval card inline → composer pinned bottom of main column.
- Primary action: **Send message**.
- Empty (new chat): centered "Start a new chat" + one line "Messages run on
  this device through the agentstore harness." + composer focused — no
  marketing hero (today's h1 intro `ui.ts:30` is retired from tabbed screens).
- Loading: skeleton messages keep composer usable-disabled with "Starting…".
- Error: chat-start failure inline above composer (§3.4 error state);
  harness-exited-after-start shows system line "The agent stopped unexpectedly.
  Your messages are saved." + "Start again" button (records survive as
  `error` status, `chat.ts:31-33`).
- Offline: Local Core unreachable → whole main replaced by error panel
  "Couldn't reach Local Core on this device." + `Check again`; sidebar keeps
  last-known rows marked stale ("Last updated …"). Cloud unreachable does
  **not** block local chat (tasks precedent `server.ts:806-808`) — banner only:
  "Cloud isn't reachable — catalog and pairing are unavailable. Local chat still works."
- Long content: §3.2 truncation + Jump-to-latest; 1000-event cap (`chat.ts:60`)
  surfaces the existing dropped-output note (`ui.ts:95`).

### 4.2 Threads
- Hierarchy: search-less list (search is **target**, session-model `:81` —
  no fake search box) of persisted sessions (`GET /v1/sessions`,
  `server.ts:636-640`), grouped Today / corner: simple reverse-chron order,
  row = §3.1. Opening a row → transcript read-only view (today's session
  transcript `ui.ts:107-112`) with "Continue in Chat" primary action if the
  session can resume (**Unknown** resume mapping §7; if unavailable, button absent, not disabled-fake).
- Primary action: **New chat** (goes to Chat tab).
- Empty: today's copy kept — "No saved sessions yet. Run `agentstore` in a
  project folder and your threads will appear here." (`ui.ts:481`).
- Error/offline: per-panel error + inline `Check again` (today only the top
  panel has retry, `ui.ts:42` — every panel gets its own).
- Long: list capped by API `limit`; truncated transcript note (`ui.ts:109`).

### 4.3 Agents
- Hierarchy: two sections exactly as today — "Agents in your catalog"
  (`GET /v1/agents`, `ui.ts:53-57`) and "Local agent projects"
  (`GET /v1/local-agents`, `ui.ts:59-63`) — rows gain: catalog rows show name
  (+slug fallback today `ui.ts:320-326`); local rows show name + path 14px
  muted (today `:387-392`). Row action: "Start chat" (primary per row) where
  an entry path is resolvable; otherwise row is informational text only.
- Primary action: **Start chat** (per row; screen-level primary mirrors first row when list non-empty, else none).
- Unpaired: today's not-paired panel verbatim (`ui.ts:45-50`, terminal pair
  command in `<code>`) replaces catalog section; local section still lists.
- Errors: catalog policy states render plainly — revoked/kill-switch/expired
  copy mirrors server strings (`server.ts:1065-1091`); `cloud_unreachable`
  maps to today's friendly line (`ui.ts:307-308`).
- Empty: today's two empty lines (`ui.ts:358,380`) kept, each with its retry.

### 4.4 Tasks
- Hierarchy: "New task" form (today `ui.ts:69-90`) becomes the screen top;
  below it task output (§3.2 tool-line rendering replaces mono dump) and
  "Recent tasks" list with status chips (today `ui.ts:662-681`, labels
  `ui.ts:542-550` — "Approval blocked" rows must link to the explanation:
  headless tasks have no approver, copy at `ui.ts:68` stays visible).
- Primary action: **Start task**.
- Running: Stop button in output header (today `:94`); status line polite.
- Empty/error/offline: today's lines (`ui.ts:655,683`) + inline retry; task
  limit (429 `server.ts:819-822`) renders its server message inline.
- Long: §3.2 line collapse + dropped-output note (`ui.ts:95`).

### 4.5 Settings
- Hierarchy: §3.6 rows grouped Connection / This device / Appearance /
  Keyboard. Connection facts from `/v1/status` incl. policy + device (§3.6).
- Primary action: **Check again** (re-runs status; the only honest write-free
  action until a settings backend exists).
- States: loading facts show "Unknown yet"/"Loading…" (today `ui.ts:37-40,749-761`);
  error → summary danger text (today only status-summary, extend to facts);
  offline → "Couldn't reach Local Core…" + retry; revoked/killed policy =
  danger-ink fact value + one-line explanation + no fake remedy button.
- Token-safety footer (today's `ui.ts:115` fine print) stays, moved here.

## 5. Critique of the current shell (ordered, worst first)

1. **Approval dead end — the trust moment has no UI.** A task that hits
   `approval_blocked` (`ui.ts:546,552-553`) renders only a status word; the
   shell copy admits approvals are denied headless (`ui.ts:68`), and no
   approval card exists anywhere in `ui.ts` despite the server shipping
   `POST /v1/chat/:id/approve` (`server.ts:759-771`) and the protocol event
   (`chat.ts:14`). The one surface where the product must show exact
   scope + consequence (§8.5/10.6, FEATURE-MATRIX `:75,102`) is absent.
   **Fix:** §3.3 approval card spec (pending/resolved/denied, deny-focused).
2. **No desktop IA: one 44rem column inside a 1280px window.** Header is a
   brand strip (`ui.ts:25-28`); everything stacks in `.shell{max-width:44rem}`
   (`ui.ts:158`), so at Electron default size most of the window is empty and
   the transcript sits below the composer target. FEATURE-MATRIX 8.1/8.2:
   destinations and sidebar "missing" (`:98-99`).
   **Fix:** §2 tabbed header + 280px sidebar + optional right panel; measure
   widens to 46rem chat column with side regions filling 1280px.
3. **Composer asks for a raw file path and unexplained risk modes.** "Agent
   entry (optional)" is a free-text path input (`ui.ts:74-77`) — invalid
   paths fail late; mode options (`ui.ts:81-85`) carry no scope gloss, so
   "Work on its own" is a guess about `fs.write`/`shell.exec` exposure
   (ADR-0021 `:34` mappings exist but are unused). No send/stop/steer/queue
   anatomy; Start re-enables while a task may still run (`ui.ts:694-709`).
   **Fix:** §3.4 composer (picker, mode glosses §3.7, busy-state honesty,
   no fake queue — busy is server truth `chat.ts:447-459`).
4. **Streaming output is an undifferentiated mono dump with no scroll or
   live-region strategy.** Every line is `.task-line` mono 14px
   (`ui.ts:219-228`, rendered `:568-574`); SSE + 2s poll both append/refresh
   (`ui.ts:626-642`) with no drive-by semantics, no autoscroll hold, no
   per-kind styling, and announcements ride one polite line (`ui.ts:93`)
   while five other `role=status` regions compete (`ui.ts:35,55,61,90,105`).
   Truncation is a footnote (`ui.ts:95`). **Fix:** §3.2 message kinds,
   scroll rules, single announcer; §4.1 long-content rules.
5. **Status honesty drift + invisible server state.** The intro claims
   "agent execution runs in the cloud sandbox" (`ui.ts:31`, also in the live
   page **Verified**) while the same page runs local harness tasks
   (`ui.ts:68`) — contradictory where-it-runs messaging, the exact invariant
   session-model `:87` forbids. Meanwhile `/v1/status` policy/device/chat
   fields (`server.ts:609-613`) are never rendered (`ui.ts:36-41` shows four
   facts), so kill-switch/revoked states are invisible in UI; retry exists
   only on the top panel (`ui.ts:42`); `--border` boundaries fail 3:1
   (§1.5) and disabled/placeholder states fall back to unmeasured UA defaults.
   **Fix:** §3.6/§4.5 settings facts + per-panel retry; replace intro copy
   with per-surface where-it-runs labels (§3.7); tokens per §1.1/§1.5.

Also noted (below the top five): no dark mode (§1.1 gap, intentional deferral
recorded); Electron menu actions `new-chat`/`focus-composer` have no page
handler in today's `ui.ts` (**Verified** by full read — no `desktop-action`
listener); thread rows use `[archived]` text (`ui.ts:499`) instead of a chip.

## 6. Screenshot / QA checklist (coordinator gate)

Capture at **1280×820** (Electron default, `lib.ts:335`), **1024×700**,
**900×600** (Electron minimum), **768** and **375** (browser companion).
Screenshots are evidence the coordinator views; this spec author did not
capture any (no browser run in this pass — **Unknown** current visuals).

Per viewport × screen (Chat, Threads, Agents, Tasks, Settings):
- [ ] Default rendered state; tab strip + sidebar/rail/drawer per §2 band
- [ ] Chat: empty new-chat; multi-turn transcript (user/assistant/system/tool);
      streaming mid-run with Stop visible; approval **pending** (focus on
      "Don't allow"), **resolved-allowed**, **resolved-denied** cards; composer
      busy state with preserved text; Jump-to-latest after scrolling up
- [ ] Chat long-content: >12-line tool output collapsed + expanded; truncated
      transcript note; 200% text zoom, no horizontal scroll
- [ ] Threads: populated list, empty state copy, transcript view, error+retry
- [ ] Agents: unpaired panel, catalog list, local list, cloud-unreachable error
- [ ] Tasks: form idle, running with output, approval-blocked row, recent list
- [ ] Settings: all facts incl. policy/device, revoked-state rendering (fixture),
      appearance row showing light-only honesty
- [ ] Offline: core stopped → §4.1 offline panel; cloud down → banner variant
- [ ] Reduced motion emulated: no transitions/smooth-scroll anywhere
- [ ] Right panel overlay at 1024 (Esc closes, focus returns); drawer at 768/375

Keyboard walkthrough (record pass/fail per step):
1. Tab from address bar: skip/first focus lands logically (brand → tabs →
   sidebar New chat → rows → main → composer); focus ring visible at every stop.
2. Ctrl+Shift+O creates a new chat and focuses the textarea; Ctrl+L focuses
   composer from any tab. (Electron builds; browser: documented equivalents.)
3. Type in composer: Enter sends, Shift+Enter newlines, counter appears >9,000.
4. Trigger approval: focus lands on "Don't allow"; Enter denies; card resolves
   to one line; focus moves to composer (not lost to body).
5. Arrow/Tab through sidebar rows; Enter opens; `aria-current` follows.
6. Esc closes drawer (768) and right-panel overlay (1024), focus returns to opener.
7. Run starts: screen reader announces start + end only (spot-check NVDA/VoiceOver
   or the live-region DOM), streaming tokens silent.
8. All controls reachable and operable keyboard-only at 375 width; targets ≥44px.

Contrast gate: re-run §1.5 computation for any hex the builder adds/changes;
no unmeasured pairing ships. `textContent`-only rendering spot-check with a
`<script>`-titled agent/session fixture (must render as inert text).

## 7. Unresolved / Unknown (coordinator decisions needed)

- **Store + Automations tabs:** Brief F §8.1 named five destinations
  Threads/Agents/Store/Automations/Settings; this spec's tab set (Chat/
  Threads/Agents/Tasks/Settings) was tasked directly. Confirm Store/
  Automations are deferred out of Desktop v1, or add tab specs.
- **Agent picker mapping:** catalog agents (`/v1/agents` proxy) → chat
  `agentEntry` path is not established in code read here (**Unknown**). Builder
  must not invent a mapping; local-projects picker is safe today.
- **Threads → resume:** opening a persisted session in Chat ("Continue")
  needs a resume contract not verified here (**Unknown**).
- **Chat vs sessions lists:** live chats (max 3 retained, `chat.ts:31`) and
  persisted sessions (`/v1/sessions`) are two sources; sidebar merge/dedup
  rule needs coordinator confirmation (§4.2 assumes both listed, chats first).
- **Harness `risk` vocabulary** in approval events: rendering rule set (§3.3)
  but exact values **Unknown** until builder fixtures arrive.
- **File Journal completeness** for diff rows/undo (§3.5): event shape verified
  (`chat.ts:15-16`), per-file data sufficiency **Unknown** in this pass.
- **Dark mode:** deliberately unspecified (§1.1). Needs its own measured token set.
- **Steer/queue:** no server contract today (busy = 409). Any queue UI requires
  a backend decision first.
- **Snapshot drift:** `ui.ts` is being edited concurrently by the chat builder;
  line numbers above are the 2026-12-12 snapshot. Re-verify against the landed
  file at the coordinator gate; section anchors (ids/classes) are the stable refs.
