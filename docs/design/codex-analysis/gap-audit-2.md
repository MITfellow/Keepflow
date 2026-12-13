# Gap audit 2 — Codex desktop shell vs AgentStore Local Core shell

- **Scope:** Read-only. No code edited, no server started/stopped.
- **Codex references viewed:** `windows-codex-windows-dark.webp`,
  `windows-codex-windows-light.webp` (same completed thread, dark/light),
  `app-codex-app-basic-dark.webp` (new-chat empty state, dark). Prior
  analyses `part-1.md`–`part-6.md` used only for screens not in those
  three windows (Plugins directory, settings appearance, automations card).
- **Ours viewed:** `ourapp-ref/desktop/` + `electron/` + `states/`.
  **These predate the latest integration and are labelled baseline-1**
  below. They prove the pre-fragment look, not the current integrated DOM.
- **Ours today (source):** `services/local-core/src/ui.ts` —
  `SHELL_HTML` (lines 37–239), `APP_CSS` (241–541), `APP_JS` (549–2337).
  Wired (imports lines 29–35, css 530–536, js 2264–2270): `sidebar-threads`,
  `header-pickers`, `threads-search`, `transcript`, `diffs`, `keyboard`,
  `empty-states`. Unwired (no import in `ui.ts`): `composer`, `approvals`,
  `settings`, `store-view`, `agents-view`, `tasks-activity` in
  `src/ui-fragments/`.
- **Labels:** Verified = seen in image or read in source. Inferred =
  reasoned from a fragment/host contract. Unknown = not verifiable here.

## Headline (Verified)

Baseline-1 is a light, top-tabbed web form inside a centred column:
site header + tab bar + permanent `<h1>Your machine, connected to
AgentStore</h1>` + honest-note, then one bordered card per tab.
Codex is a full-height two-region window: persistent left sidebar
(~25%) + flexible main pane, **no global H1, no top tab bar**, thread
title/actions in a slim main header, composer pinned at the main-pane
bottom. The current source has softened this only inside the Chat tab
(`.chat-layout` grid 260px + 1fr, ≥1100px + 320px changes column,
`ui.ts:414-419,529`) — the outer frame, type scale, and light-only
tokens are unchanged. `dark-forced.png` (baseline-1) is pixel-identical
light; `APP_CSS` has no dark token set and no `prefers-color-scheme`
block (only `prefers-reduced-motion`, lines 538–540).

Severity key: **blocker** = shell does not read as the same product
class / a wired path is dead; **major** = recognizable but wrong
pattern or missing primary surface; **minor** = polish/detail.

---

## 1. Chat / thread view

| Codex pattern observed | Ours today | Sev. | Fixing slice |
|---|---|---|---|
| Flat transcript: muted one-line “Ran …” command records truncating at pane edge, then full-weight assistant prose; inline blue file links; centred hairline “Worked for 6m 40s” divider; outcome paragraphs (`windows-*-dark/light`) | Bubble cards: `.chat-message` max-width 88%, bordered, user right / assistant left (`ui.ts:447-460`); tool lines go to collapsed `.chat-details` (`renderLineDetails`, 1346ff); scroll box capped `max-height:36rem` inside a bordered card (437–445). Result is a sentence line via `appendChatSystem` (1545), no duration divider, no file-link chips | **blocker** | `transcript` fragment — **partially wired**: css/js loaded (533, 2267) but its `html` (wrap + `#chat-transcript-latest` pill) is never inserted and `dxAppendMessage` is never called from `ui.ts` (legacy `appendChat*` still used). Coordinator: insert fragment html, route `renderChatEvent` through `dxAppendMessage` (tool grouping + scroll-hold/Latest pill), retire bubble styles |
| Slim main header: thread title + grey project + `…`; right: play, outlined pills Open / Hand off / Commit, panel icon, diff total `+889 -0`, share (`windows-*`) | No thread header. Persistent page `<h1>` + honest-note (63–64), then `Chat` `<h2>` (80), status sentence `#chat-status-line` (84), and a lone “Changes” toggle button (85) | **blocker** | Coordinator layout slice (no fragment owns this). Build header from `currentChatRecord` (status/session/agent/cwd already formatted at 1279–1292). **Do not copy** Open-in-editor/Hand off/Commit (see §10) — replace with own actions (e.g. Changes toggle, Stop, overflow) or omit |
| Empty state: centred “What should we build in \<project\>?” + composer card + suggestion rows; sidebar “No chats” (`basic-dark`) | “Start a new chat or pick one from the list.” plain line (84) above an empty bordered transcript; baseline-1 sidebar says “No open chats yet…” | major | `empty-states` fragment — css/js wired (536, 2270) but `dxShowEmptyState` has **zero call sites** in `ui.ts`. Call it for empty transcript / no open chats / no threads |
| Floating scroll-to-bottom; collapsible history (part-1 §7) | Legacy `scrollTranscript()` auto-sticks only near bottom / after user msg (1310–1317); no Latest pill in DOM | minor | `transcript` fragment pill (above) |

## 2. Sidebar

| Codex pattern observed | Ours today | Sev. | Fixing slice |
|---|---|---|---|
| Sidebar is the shell: full height, persists across screens; top: toggle icon, “New thread”, “Automations”, “Skills” (Windows) or “New chat / Search / Plugins / Automations” (basic-dark); sections below; **Settings pinned bottom** | Sidebar exists **only inside the Chat tab** as a 260px bordered card (`#tab-chat` → `.chat-layout`, `ui.ts:81-127`); switching tabs removes it. Above it sit site-header + tab bar + H1. Settings is a top tab, not sidebar-bottom | **blocker** | Coordinator layout slice: hoist sidebar out of `#tab-chat` to app frame; demote tab bar (or delete); pin Settings bottom-left. No fragment does this — `sidebar-threads` assumes the in-tab aside |
| Project-grouped threads: folder rows, indented/selected thread row, `+1 -9` + relative `6m`, “Add project”; filter + panel icons at section headers (`windows-*`) | `sidebar-threads.html` mock has grouping markup + search field, but `loadSessions()` still renders **flat** `.session-open` buttons + meta line into `#sidebar-sessions-list` (`ui.ts:928-943`); fragment header admits this (sidebar-threads.ts:33–45). Baseline-1 meta is `AgentStore · 12/12/2026, 2:38:32 PM` + a full “Resume in chat” pill per row | **blocker** | Coordinator data slice: retarget `loadSessions()` to grouped rows (`data-project/session-id/entry/cwd`, `.dx-side-row`), relative time, status pill/dot, selected row; adapter for `dx-resume-session` already exists (`ui.ts:2290-2298`) |
| Recents above projects: status glyph (spinner/sparkle/blue dot), truncated title, right-aligned `5m/7m/8m`, green “Awaiting approval” pill, share icon (`windows-*`) | Two stacked lists in one card: “Open chats” then “Threads” (sidebar fragment); counts as prose (“7 threads saved on this device:”). No relative times, no status glyph/pill anywhere in baseline-1 or `loadSessions` | major | Same slice as above + approvals slice (§4) for the awaiting pill. Needs per-thread status from `/v1/sessions` — **Unknown** if payload carries approval/run state; verify before designing glyphs |
| Search as a sidebar nav row (`basic-dark`) | Search field exists in sidebar mock (`#dx-side-search`) **and** a separate Threads-tab search (`threadsSearchFragment.html`, `ui.ts:134`); filtering is text-fallback because `window.dxThreadsCache` is never set in `ui.ts` (Verified: no assignment) | major | `threads-search` (wired) + coordinator: set `dxThreadsCache` + `data-thread-id` in `loadSessions()`; pick **one** search surface (sidebar) and retire the Threads-tab duplicate |

## 3. Composer

| Codex pattern observed | Ours today | Sev. | Fixing slice |
|---|---|---|---|
| One rounded card: placeholder, bottom row = `+` attach, permissions pill (left), model + effort pills, mic, circular ↑ send (muted grey empty / solid when typed); **under-strip:** Local / Default permissions / branch (`windows-*`, `basic-dark`) | Stacked labelled form (baseline-1 and source `ui.ts:87-124`): Message textarea (3 rows), then Agent select + free-text “Agent entry” path + Mode select, then a 7-button row Attach / Queue / Steer / Send / Stop / Undo / Close chat. Send is a black rectangle, always primary-looking; no disabled-empty state; no circular send | **blocker** | `composer` fragment (**unwired**): insert after `#chat-input`, own the attach path (drop legacy `readAttachment/onAttachmentsChosen` or files read twice — fragment header §2), send via `dxComposer.getComposedText()`. Coordinator must also restyle raw controls into the card (fragment does not restyle Send/Stop/Undo/Close) |
| Model/effort chosen inside composer, popover with check + effort in grey (part-2 §6) | `header-pickers` (wired) puts agent + disabled model/effort selects + cost/context chips in the **site header** (53). Duplicates composer selects by design; model/effort disabled (“set by agent manifest in this build”) | major | Coordinator decision: header placement contradicts both Codex windows (inside/under composer). Either move pickers into composer card or retire header duplicates; do not ship both. Cost/context chips need a numbers source — **no backend known; leave em-dash honest default** (fragment already does) |
| Attach: `+`, drag-over pale-blue state, file chip with ×, `@`/`/` tokens in placeholder (part-6 §§2–3) | “Attach” button + hidden file input + note line (112–115); attachments appended as text server-side (max 65,536 B/file). No drag-over state, no chips, no @-mention listbox | major | `composer` fragment (mention listbox via `window.dxMentionItems`/`setMentionItems` built from `/v1/local-agents` — coordinator wiring). Drag-and-drop: **Unknown** if fragment covers it; verify, else coordinator slice |
| Mode/permissions as a quiet pill; “Full access” flagged orange-red when permissive (part-6) | Mode is a full labelled `<select>` (“Ask before acting” default) — functionally equivalent, visually a form field | minor | `header-pickers` `dx-mode-change` contract exists; visual pill restyle is coordinator CSS. Keep plain-language labels (AgentStore invariant) over Codex wording |

## 4. Approvals

| Codex pattern observed | Ours today | Sev. | Fixing slice |
|---|---|---|---|
| In the three key windows: only the surface signal — green “Awaiting approval” pill on the sidebar recents row (`windows-*`). No expanded card is shown; card anatomy comes from prior analyses (part-3 §4 permission modes; part-6 §10 grouped toggles modal) | Legacy card in transcript: title, monospace `<pre>` detail, “Risk: x” chip, scope buttons **in server order**, focus = Deny unless low/none (`ui.ts:1410-1485`). No pending count, no outcome replacement (note line mutates), no project/agent provenance lines | major | `approvals` fragment (**unwired**): `dxRenderApproval(container, approval, {onDecision})` — Deny-leftmost order, risk-based primary/focus (Deny filled at medium+), pending count, outcome line replaces card on promise fulfilment, `once/deny/task/project` scopes. Coordinator: route `type==="approval"` events (1564–1565) to it and map `onDecision` onto existing `decideApproval` endpoint; **retire legacy renderer** or both will render |
| Permission choice with per-option helper text + risky option flagged (part-3 §4) | Risk shown as bare chip text; no consequence copy per scope | minor | `approvals` fragment (risk/provenance fields) if server event supplies them — **Unknown** payload richness; verify event shape in `chat.ts` before promising UI |

## 5. Changes / diffs

| Codex pattern observed | Ours today | Sev. | Fixing slice |
|---|---|---|---|
| **Inline** completion card between transcript and composer: “1 file changed”, Undo top-right, file row `Views/MainPage.xaml +1 -9` (green/red); header carries aggregate `+889 -0` (`windows-*`) | **Hidden right aside** (`#chat-changes-panel`, 126) toggled by the “Changes” button above the transcript; opens only after a result with `runId` (`loadChatChanges`, 2274–2288); ≥1100px third column else stacks below (529, 516–518) | **blocker** (pattern) | `diffs` fragment (wired html/css/js, 534/2268): `dxRenderChanges(el, journalRun)` + `dx-undo-request` listener already wired (2300–2302). Coordinator: decide inline-card vs right-panel (Codex = inline; right panel can remain as expanded view). Backend **exists**: `GET /v1/journal/:runId` in `server.ts:1029ff` enriches changes with line diffs — fragment header (“backend is a follow-up”) is stale. **Unknown:** payload field names vs fragment’s expected `{path,kind,beforeSize,afterSize,diff/lines,conflicts}` and whether ± counts are derivable — verify shape before gate |
| Per-file expander + Review action; “+14 more” collapse (part-5 §§3,8) | Fragment renders diff/lines/conflicts only “when a host supplies them”; Undo button starts disabled | major | Coordinator: pass enriched journal payload through; add Review/expand behaviour only if diff lines present in payload |
| Header diff total | No aggregate ± anywhere in chat header (there is no chat header) | minor | Coordinator layout slice (§1), fed by journal payload |

## 6. Threads list (dedicated view)

| Codex pattern observed | Ours today | Sev. | Fixing slice |
|---|---|---|---|
| No separate Threads page in either window: threads live in the sidebar (recents + project groups, §2). Basic-dark has a “Chats” section with explicit “No chats” empty state | Separate “Threads” tab (130–143): full-width card list, each row title + `project · absolute datetime · N messages [archived]` + Resume pill; transcript renders below the list in-page (`.session-message` rows) | major | `threads-search` (wired, §2) + `empty-states`. Coordinator: either demote Threads tab to sidebar-only (Codex pattern) or keep tab as transcript reader linked from sidebar rows (current sidebar click already does `switchTab("threads")`, 938). **Duplicate lists are the gap**, not the tab itself |
| Relative age right-aligned (`5m`, `1w`, `2w` in basic-dark Pinned) | Absolute locale datetime strings, wrapping mid-line in baseline-1 (`2:38:32\nPM`) | minor | Coordinator formatting in `loadSessions` (`sessionDate`, 798–802) — relative formatter needed |

## 7. Agents / store

| Codex pattern observed | Ours today | Sev. | Fixing slice |
|---|---|---|---|
| Key windows: “Plugins / Skills / Automations” sidebar destinations only. Catalog anatomy from part-5 §2: tabs Plugins/Skills, source filter pills, search, hero card, two-column rows (icon tile, name, 1-line muted desc, circled `+` or check) | Agents tab = two text lists: cloud (`li.textContent = name` only, 723–725) and local (name + path, 769–778). Baseline-1 unpaired: tab body is one note sentence, lists hidden (`paired-content` hidden, 2148–2156). No publisher, pricing, permissions, description, select action | **blocker** | **Unwired:** `agents-view` (local+cloud rows, publisher/pricing, honest permissions line, “Use in chat” → `dx-use-agent`) **and** `store-view` (read-only catalog, deliberately no install). They overlap the same tab — coordinator must pick/merge one, add the missing `dx-use-agent` listener in `ui.ts` (none today), and keep “install happens on web storefront” honesty. **Never** copy Codex one-click `+` install (AgentStore invariant: permission review first) |
| Installed state per row (check vs `+`) | No installed/saved state; “listed” vs “saved” not distinguished in desktop lists (web catalog has this distinction — desktop does not surface it) | major | `agents-view`/`store-view` slice, fed by `/v1/agents` + `/v1/status.paired` (both fragments already gate on pairing) |

## 8. Tasks

| Codex pattern observed | Ours today | Sev. | Fixing slice |
|---|---|---|---|
| No Tasks tab: “Automations” is a sidebar destination (card anatomy in part-1 §5: prompt area + project/schedule/model footer pills + Cancel/Create); running work surfaces as sidebar recents with spinner + relative time | Tasks tab = “New task” form permanently on top (textarea + agent-entry path + mode, 163–200), output stream below, then “Recent tasks” list (status chip inside row button). Baseline-1: form dominates; list below fold | major | `tasks-activity` fragment (**unwired**): replaces recent-list block — Running/Finished groups, status dot+text, elapsed/duration, Stop-only-while-running, Refresh, session-resume dispatch (listener exists, 2290). Coordinator: swap `loadTasks` rendering; consider collapsing New-task form behind the composer pattern. **No automations backend — do not fake schedule/create UI** (fragment header agrees) |
| Running indicator persistent in sidebar | Running tasks invisible outside Tasks tab (status pill only) | minor | Sidebar recents slice (§2) once session/task status is surfaced |

## 9. Settings

| Codex pattern observed | Ours today | Sev. | Fixing slice |
|---|---|---|---|
| Settings pinned at sidebar bottom (`windows-*`, `basic-dark`). Full settings (part-1 §9): left nav (General/Appearance/Configuration/…/Archived threads) + pane; Appearance = Light/Dark/System segmented control, accent/bg/fg hex, UI/code fonts, translucent-sidebar toggle, contrast slider, pointer-cursor toggle, font-size px | Settings tab = single-column card: “Connection status” definition list (Pairing/Cloud reachable/Cloud address/Policy/Device/counts/version, 206–215), “Check again” button, “Not paired” CLI instruction (`agentstore local pair --token-env …`), 2-line CLI note. No nav, no appearance/theme controls, no toggles | **blocker** (theme) / major (structure) | `settings` fragment (**unwired**): renders from `GET /v1/status` only, honest-empty account/workspace/dataDir rows, disabled danger-zone (no delete backend faked). It replaces — not supplements — the inline panel (same ids). Theme: needs coordinator token + persistence decision (localStorage vs server) — **Unknown** if Electron shell has a theme bridge; do not build appearance UI before that decision |
| Light/dark parity: identical layout, swapped tokens (`windows-light` vs `windows-dark`) | Light only. Tokens are 9 light values (241–252); dark-forced baseline-1 proves no dark render | **blocker** | Coordinator CSS slice: add dark token set (sidebar, main, composer, cards, borders) + `prefers-color-scheme` and/or manual toggle wired to settings. Fragments use `var(--ink/paper/inset/muted/border…)` fallbacks — mostly token-ready (Verified in fragment css samples) |

## 10. Must NOT copy / no backend (Verified against source)

**Proprietary / brand — do not copy:**
- “Codex” wordmark, orb logo, traffic-light/mac chrome on Windows
  (part-2 §1 is macOS; Electron must use native Windows frame —
  **Unknown:** current `BrowserWindow` frame config not inspected here).
- Model names (`GPT-5.3-Codex`, `GPT-5.4`), copy (“Ask Codex anything”,
  “What should we build in …?”), purple editor icon, plugin brand
  icons/names (Gmail/Slack/Linear…), blue-purple marketing wallpapers.
- Green/red is reserved for diff counts in Codex — keep that semantic
  scoping; don’t borrow its exact values as “brand”.

**Cloud-only features we lack — do not fake:**
- Hand off, Commit/PR, “Open” in editor, share/external, cloud
  “Work in Cloud / This computer” execution switch (part-5 §6 is a
  menu for a backend we don’t have; ours is honestly local-harness).
- Automations scheduling, Plugins/Skills install, in-app browser +
  commenting split pane, best-of-N parallel versions, voice/mic dictation,
  `@`-mention of external apps, mobile companion sync.

**Backend gaps behind otherwise-wirable UI:**
- Model/effort list + cost/context numbers: no source endpoint known;
  `header-pickers` ships them disabled/em-dash on purpose. Keep honest.
- Approvals payload richness (provenance, affected resources, pending
  count): fragment handles optionally; server event shape unverified here.
- Journal payload shape vs `diffs` fragment contract: endpoint exists
  (`server.ts:1029ff`); field mapping unverified here.
- Store install action: deliberately absent (`store-view`); install is
  web-storefront + permission review. Agents “Use in chat” listener
  (`dx-use-agent`) does not exist in `ui.ts` yet.
- Settings account/workspace/dataDir + any delete operation: status
  payload doesn’t report them; fragment renders honest-empty/disabled.
- Sidebar status glyphs (awaiting-approval pill, spinner recents):
  needs run/approval state on `/v1/sessions` entries — unverified.

---

## Ranked fix list for the coordinator integration gate

1. **Shell frame + theme tokens** (blocker; coordinator, no fragment):
   persistent full-height sidebar across tabs, delete/demote top tab
   bar + permanent H1, Settings pinned bottom, light+dark token sets
   applied to one component tree. Gate: screenshots dark+light at
   375/768/1280 show identical layout, sidebar never disappears.
2. **Composer fragment** (blocker): wire `composer.ts`, retire legacy
   attach listeners, card layout with circular send states; decide
   header-pickers placement (move into composer or drop duplicates).
   Gate: one attach path, send disabled-empty/active-typed, no
   duplicate selects; attachments still respect 65,536 B / 100k char caps.
3. **Approvals fragment** (major): route approval events to
   `dxRenderApproval`, map `onDecision` to existing decide call,
   retire `renderApprovalCard`. Gate: Deny-first order, risk-based
   primary, outcome replaces card, keyboard Y/N/T/P + focus preserved.
4. **Transcript fragment adoption** (major): insert its html, route
   events via `dxAppendMessage`, tool-line grouping + Latest pill,
   “Worked for …” divider + inline file references. Gate: no bubble
   cards; scroll-hold works; textContent-only (no innerHTML regression).
5. **Changes inline card + journal mapping** (blocker/major): verify
   `/v1/journal/:runId` payload against `diffs` contract, render
   inline completion card (or document right-panel choice), Undo via
   existing `dx-undo-request`. Gate: per-file ± counts shown or
   honestly omitted; panel never claims success on fetch failure.
6. **Sidebar/threads data rendering** (blocker): grouped-by-project
   rows, relative time, selected row, status pill/dot, search cache
   (`dxThreadsCache` + `data-thread-id`), single search surface.
   Gate: sidebar rows resume via existing listener; search filters
   both lists; no absolute-datetime wrap.
7. **Agents/store merge** (blocker): choose `agents-view` vs
   `store-view` (or merge), add `dx-use-agent` listener, publisher/
   pricing/permissions honest lines, unpaired state. Gate: no blind
   install; pairing gate honoured; “Use in chat” sets composer agent.
8. **Tasks-activity swap** (major): replace recent-tasks rendering,
   keep New-task form secondary; no automations UI. Gate: Running/
   Finished groups, Stop only while running, resume dispatch works.
9. **Settings fragment + theme decision** (major): replace inline
   status panel, honest-empty rows; only then expose any appearance
   control. Gate: no invented account/workspace values; danger zone
   stays disabled until a backend exists.
10. **Empty-states adoption** (minor, cheap): call `dxShowEmptyState`
    for no-chats/no-threads/no-tasks/not-paired (css/js already loaded,
    zero call sites today). Gate: every empty list has title+body+action.

**Unknowns to resolve at the gate (not blocking this audit):**
Electron native frame/titlebar config; `/v1/sessions` status fields
for sidebar glyphs; approval event payload richness; journal payload
field names vs `diffs` contract; theme persistence mechanism;
composer drag-and-drop coverage in the fragment.
