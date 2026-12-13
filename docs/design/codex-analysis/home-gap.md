# Codex Home — gap analysis vs AgentStore Home (parity2)

- **Date / status:** 2026-12-13. Docs-only comparison; no code changed.
- **Codex reference (viewed both):**
  `…\codex-ref\app\app-codex-app-basic-dark.webp`,
  `…\codex-ref\app\app-codex-app-basic-light.webp`
  (layout identical in both; only theme differs).
- **Ours (viewed both):**
  `…\ourapp-ref\parity2\chat-light.png` — **actually dark persisted** (visually
  identical to `chat-dark.png`) — and `chat-dark.png`.
  **Light theme is therefore not verified by these captures.**
- **Code read:** `services/local-core/src/ui.ts` `SHELL_HTML` chat section
  (lines 88–151, CSS 525–533, suggestion wiring 2408–2418) and
  `services/local-core/src/ui-fragments/sidebar-threads.ts` contract
  (header comment lines 1–47; host ids `#chat-new`,
  `#sidebar-sessions-list`, …; `dx-resume-session` event).

## Coordinator status as of writing (mid-integration)

Verified in current `ui.ts` — the screenshots **predate or do not show**
these pieces, so re-capture is required before closing the affected rows:

- **Hero prompt — interim hack, not a fragment.** There is no hero fragment
  file/import. Current code fakes it in CSS: `.dx-transcript-empty`
  `font-size: 0` with `::after { content: "What should we work on?" }`
  (`ui.ts:527–528`), centred via `:has(#chat-transcript-empty)` flex rules
  (`ui.ts:525–526`). Screenshots instead show small “No messages yet.”
  So: code has a hero, screenshot does not, and the CSS-text approach is
  fragile (screen-reader/keyboard behaviour **Unknown** — test it).
- **Suggestions — inline, not yet a fragment.** Three buttons are inline in
  `SHELL_HTML` (`ui.ts:143–147`: Continue your latest thread / Browse saved
  threads / Check connection in Settings), shown only when the transcript
  is empty (CSS 530–533) and wired at `ui.ts:2408–2418`. No suggestions
  fragment is imported (imports at `ui.ts:29–40`). Not visible in either
  parity2 screenshot.
- **`home-composer-shell.ts` exists on disk but is not imported** anywhere
  in `ui.ts` (grep-verified). It is CSS-only (radius 20px; dark composer
  `#26262c`) awaiting the coordinator splice after the composer fragment.
- **Sidebar order drifts from the screenshot.** Screenshot order: brand →
  New chat → search → Open chats/Threads → status pills → Chat/Threads/
  Agents/Tasks/Settings nav at the bottom. Current code order
  (`ui.ts:53–71`): brand → tab-bar nav → sidebar fragment → status pills.
  Treat the screenshot sidebar order as stale; re-capture after integration.

## Region table

Severity is for a Home-first build: **Critical** blocks the Codex-Home read,
**High** is a visible structural mismatch, **Medium** is polish/IA debt,
**Low** = close enough with a tweak. Fix owner tag: `fragment` =
`ui-fragments/*`, `coordinator` = `ui.ts` splice/CSS/order, `backend` =
Local Core API/data.

| Region | Codex (dark + light, same layout) | Ours (parity2 screenshots) | Gap severity | Fix (owner) |
|---|---|---|---|---|
| **Sidebar nav** | Top nav rows, icon + label only: New chat, Search, Plugins, Automations. No brand name, no boxed button, no search *input*. | Brand “AgentStore Desktop” row; “New chat” as a full bordered button; labelled “Search threads” input; section nav (Chat/Threads/Agents/Tasks/Settings) sits at the bottom in the screenshot (top in current code — see drift note). Noise-heavy, two competing nav systems. | **High** | `fragment` sidebar-threads: demote brand, make New chat a nav row (keep `#chat-new` id), drop the labelled search field to a plain Search row or compact input. `coordinator`: settle one nav order and splice once. No backend. |
| **Pinned** | “Pinned” section under nav: pin-icon rows, title left, relative time right (`1w`, `2w`, `1mo`). | **Absent.** No pinned concept; sidebar starts with “Open chats” empty text (“No open chats yet. Choose ‘New chat’ to start one.”). | **High** (feature absent, not just styled) | `backend`: sessions have no pinned/starred flag in evidence read (id/title/project/agent/status only) — add one only if approved. `fragment`: render Pinned section only when ≥1 pinned item exists; never render an empty/fake section. Until then, omit the section honestly. |
| **Projects** | “Projects” section: folder-icon rows (burger-restaurant, fitness-tracker, …), heading has filter + new-folder icon buttons. Projects are first-class, independent of chats. | No standalone Projects list. Project appears only as a group heading (“AgentStore”) derived from session `projectPath` basename inside the Threads list. No create/filter affordance; selecting a project does nothing to the hero/composer. | **Medium–High** | `fragment` sidebar-threads: promote the existing `dx-side-group`/`dx-side-group-toggle` groups to a Projects section using distinct project paths already returned by `/v1/sessions` (coordinator-side derivation in `loadSessions`). `coordinator`: selecting a project scopes hero copy + under-composer chip. `backend`: a real projects endpoint is **Unknown** — do not invent create-project until one exists. |
| **Chats** | “Chats” section below Projects, heading with filter + compose icons; muted “No chats” when empty. Pinned is separate, above. | Two overlapping concepts: “Open chats” (empty-state prose) + “Threads” (“7 threads saved on this device:”) with rows showing **file-entry meta** (`agent.ts · 18h ago`, `hello-entry.ts · 19h ago`) and indistinguishable duplicate titles (`world` ×4). “Resume in chat” is hover/focus-only (fragment CSS `opacity: 0`), invisible in screenshots. | **High** | `fragment`: one Chats list (open + recent saved clearly separated or merged labelled by status); row = title + relative time + project; drop file-basename meta; make the whole row activate (resume/open), not a hover-only button. `coordinator`: stop rendering duplicate “world” rows as if distinct — title quality is upstream. `backend`: session-title generation is out of Home scope; flag it, don’t paper over it in CSS. |
| **Settings pin** | “Settings” gear row pinned to the **bottom** of the sidebar, always visible. | Screenshot: Settings is the last nav item at the bottom (visible, but just another tab row under status pills). Current code: Settings tab sits 5th in the top tab-bar (`ui.ts:58–64`), so the bottom pin is lost; status pills (Core/Policy/Device) occupy the sidebar instead. | **Medium** | `coordinator`: pin Settings to the sidebar footer (sticky bottom row), move status pills above it as one compact line or into Settings. `fragment` (settings) unchanged. No backend. |
| **Header** | Minimal bar: “New chat” left; right side only small pill dropdowns, a `Commit` pill, diff counts (`+1,368 −13`), panel icon. Mostly empty. | Crowded row: “New chat” + “Default agent (flagship)” select + “Balanced” select + bold “This device” + “Context—” / “Cost—” placeholders + outlined “Changes” button; below it a status line (“Start a new chat or pick one from the list.”). Reads unfinished. | **High** | `coordinator`: title left, **Changes as the only right pill** (shown when diffs exist). Move agent/model/mode pickers out of the header (`header-pickers` fragment currently lives here, `ui.ts:92–98`). `backend`: “Context—/Cost—” must show real computed values or be removed until they can — placeholders are not a state. Remove/relocate the status line into the hero subtext. |
| **Prompt (hero)** | Large centred prompt above the composer, project-aware: “What should we build in fitness-tracker?” Dark bg = white text; light = black. Composer stack sits mid-viewport with big negative space above/below. | Screenshot: **no hero** — small “No messages yet.” near the top, composer at ~⅓ height, token disclaimer directly under it. Current code (unscreenshotted) has the CSS `::after` “What should we work on?” hack (`ui.ts:528`) — generic, not project-aware. | **Critical** in screenshot; **High** residual in code | `fragment` (hero/suggestions work already in flight per coordinator): replace the `::after` hack with a real heading element, project-aware copy (“…in ‹project›?”) when a project is selected, plain generic copy otherwise. `coordinator`: splice + re-screenshot dark **and** light before calling it done. No backend (project selection is coordinator state). |
| **Composer** | One rounded card. Placeholder one line: “Ask Codex anything. @ to use plugins or use files”. **One** control row inside: `+` · “Default permissions⌄” left; right: model⌄, effort⌄, mic, circular ↑ send (grey when empty). | Screenshot: textarea placeholder “Type a message, or /help for commands” (current code: “Ask AgentStore anything. @ to mention an agent”, `ui.ts:108`); then a micro-row (“@ to mention” / “0 / 9000 characters”), then a wrapped control row: `+`, **duplicate** “Default agent (flagship)” select (also in header), free-text “Agent entry path (blank = default flag)” input, mode select, Stop, Undo — then a second row with “Close chat” and the ↑ send stranded bottom-right. Stop/Undo are showing on an idle Home. | **Critical** | `fragment` composer + `home-composer-shell` splice (coordinator): single control row — `+` · permission/mode⌄ left; right: agent/model⌄ · circular ↑. Move agent-entry free-text into an advanced popover/Settings (it is not Home material); Stop only while running, Undo after a change, Close chat to the header; char-count only near the limit. Agent list already exists (`/v1/local-agents`, coordinator). No new backend. |
| **Under-composer row** | Attached inset strip directly under the card: folder “fitness-tracker⌄” · monitor “Work locally⌄” · branch “main⌄”. Visually part of the composer, slightly darker/inset. | **Absent.** Directly under our composer sits the global token disclaimer paragraph (“Your paired token stays on this machine…”, `ui.ts:246`) — security prose in the most valuable Home slot. | **High** | `coordinator`: add the strip inside/below the composer card — project⌄ (selected project, else “No project”), “This device” (honest: local harness, already the header label). Branch⌄ **only if** a backend git-branch value exists (**Unknown** — omit rather than fake `main`). Move the token disclaimer to the sidebar footer/Settings, small and muted. |
| **Suggestions** | Three full-width hairline rows under the strip, aligned to composer width, muted text with small icons: “Wire the API into Vite builds”, “Retarget the dashboard cards to workouts”, “Connect your favorite apps to Codex”. Specific next actions, not navigation. | Screenshot: **none visible**. Current code: three generic navigation buttons inline (`ui.ts:143–147`), gated on empty transcript, wired to resume-latest/Threads/Settings (`ui.ts:2408–2418`). Position is right (under composer); copy is app-chrome, not task suggestions; no icons; not yet a fragment. | **High** (screenshot) / **Medium** (code) | `fragment` (in flight): replace inline markup with the suggestions fragment, preserve the existing handlers/ids contract (`home-resume-latest`, `home-open-threads`, `home-open-settings`). Make the first row dynamic — latest resumable session title (coordinator already computes `latestResumableSession`). Show “Check connection” only when not paired. `coordinator`: re-screenshot empty + non-empty states. No backend beyond existing sessions/status. |

Theme note: Codex light = pale blue-grey sidebar tint, white main, white card
with hairline border, light-grey under-strip. Ours light is **Unknown** —
both parity2 captures are dark, so no light-token claim is made here.

## NOT-copy items — Codex cloud features

Do not copy these labels/features. Map each to an honest AgentStore
equivalent that already exists, or declare it absent:

| Codex item | Verdict | Honest AgentStore equivalent / absence |
|---|---|---|
| **Plugins** (sidebar row, `@` plugins in placeholder, “Connect your favorite apps to Codex”) | **Do not copy.** No plugin-directory backend is evidenced. | **Agents tab** (cloud catalog + local projects) — label it “Agents”, never “Plugins”. Composer `@` already mentions *agents* (`ui.ts:108` placeholder). A plugins directory is absent until a backend exists. |
| **Automations** (sidebar clock row — scheduled recurring runs) | **Do not copy.** No scheduler backend is evidenced. | **Tasks tab** = one-shot headless runs on this device (`ui.ts:176–211`). That is not scheduling. Automations absent — no clock row implying cron until a scheduler backend + its approval/permission model exist. |
| **Commit** pill + diff `+1,368 −13` (header) | **Do not copy the label/action.** AgentStore journals file changes; a git-commit action backend is **Unknown**. | **Changes** button/panel (`diffs` fragment, imported `ui.ts:33`) showing journaled changes. Show +/− counts only if computed from the journal. Rename to Commit only if/when a real commit backend ships. |
| **Model picker “GPT-5.4” + “Extra High”** (composer right side) | **Copy the styling only, never the names.** GPT-5.4/Extra High are Codex cloud offerings. | Our header already has “Default agent (flagship)” + “Balanced” selects (`header-pickers` fragment). Keep a picker only for values the harness actually exposes; label by configured agent. What “Balanced” maps to server-side is **Unknown** — verify before rendering it as a model/effort claim. |
| **Voice mic** (composer) | **Absent — omit the icon.** No speech/ASR backend or permission flow is evidenced. | None. A dead mic button is worse than no button. Add only with a real ASR backend + mic-permission UX. |
| Window chrome (traffic lights, floating card on wallpaper) | OS/desktop chrome, not product UI. | Nothing. Our Electron window controls (`win-controls`, `ui.ts:2393–2406`) already handle this layer. |
| “Work locally⌄” (under-composer) | **Actually honest for us — keep the concept.** | “This device” strip item: chats/tasks run locally through the agentstore CLI harness (stated in `ui.ts:179,215,246`). Keep plain wording; do not imply cloud execution. |

## Ranked top-8 fixes — Home-first build order

1. **Hero prompt as a real element** (`fragment` + `coordinator`). Replace
   the CSS `::after` “What should we work on?” (`ui.ts:528`) with a proper
   heading, project-aware when a project is selected, and verify the
   centred stack by screenshot in dark **and** light. This is the single
   biggest Codex-Home signal and it is absent from both captures.
2. **De-clutter the composer to one control row** (`fragment` composer,
   `coordinator` splices the waiting `home-composer-shell.ts` CSS). Remove
   the duplicate agent select, the agent-entry free-text input, idle
   Stop/Undo, and “Close chat” from the card; circular ↑ send on the same
   row as the pickers.
3. **One sidebar nav order, Settings pinned bottom** (`coordinator` +
   `fragment` sidebar-threads). Resolve the screenshot-vs-code order
   drift, demote the brand row, turn “New chat” into a nav row, and move
   Core/Policy/Device pills out of prime sidebar space.
4. **Slim the header** (`coordinator`; `header-pickers` fragment relocates
   into the composer row). Title left, Changes pill right only; delete
   “Context—/Cost—” placeholders until the backend computes real values;
   fold the status line into the hero.
5. **Under-composer context strip** (`coordinator`). Project⌄ + “This
   device” attached under the card; branch only if a real value exists.
   Evict the token-disclaimer paragraph from this slot (sidebar footer /
   Settings, small).
6. **Finish the suggestions fragment** (`fragment`, handlers already wired
   at `ui.ts:2408–2418`). Replace inline markup, make row 1 the latest
   resumable thread by title, gate the Settings row on not-paired.
7. **Sidebar Chats/Projects IA** (`fragment` sidebar-threads;
   `backend` only if Pinned is approved). Single Chats list with
   title/time/project rows and whole-row activation (kill hover-only
   Resume and file-basename meta); promote project groups to a Projects
   section scoped to the hero/composer; add a Pinned section **only**
   backed by a real pinned flag — otherwise omit it.
8. **Honest placeholders + theme verification** (`coordinator`/`backend`).
   No “—” chips, no fake branch/commit/plugin/automation labels (see
   NOT-copy table); re-capture parity screenshots in light and dark after
   1–7 land — current `chat-light.png` is dark-persisted, so light Home
   is presently unverified.

## Evidence notes

- **Verified (read/rendered):** both Codex images; both parity2 images
  (dark-appearing, no visible hero/suggestions); `ui.ts` chat section,
  CSS gates and suggestion wiring with line numbers above; sidebar
  fragment host-id/event contract; `home-composer-shell.ts` present but
  unimported; no hero/suggestions fragment import in `ui.ts:29–40`.
- **Inferred:** parity2 screenshots predate the current hero/suggestions
  CSS (code would render them under `:has(#chat-transcript-empty)`).
- **Unknown:** light-theme appearance; backend projects/git-branch/
  model-effort/scheduler/plugin surfaces; screen-reader behaviour of the
  `font-size: 0` + `::after` hero text; what the “Balanced” header select
  maps to server-side.
