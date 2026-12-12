# Codex integration plan — Local Core shell (`ui.ts`)

- **Status:** plan only, for coordinator gate. No code in this document.
- **Snapshot (Verified, 2026-12-12T17:23+05:30):** read `services/local-core/src/ui.ts`
  (2206 lines), `services/local-core/src/server.ts` (1665 lines), `docs/design/desktop-ui-spec.md`,
  `docs/design/desktop-interactions.md`. `docs/design/codex-analysis/` was **absent** at read time
  (concurrent writers); this plan depends only on the two spec docs + code, not on analysis parts.
- **Headline drift (Verified):** both specs were written against a pre-chat 782-line `ui.ts`
  (`desktop-ui-spec.md:6-7,665-667`). The landed `ui.ts` already implements most of the target:
  5 tabs, chat composer/transcript, approval cards, queue/steer, core-token acquisition, and
  fetch+ReadableStream SSE. Integration is therefore **reconciliation + restyle + gap-fill**, not
  greenfield insertion. Do not re-add fragments that already exist (see §3).
- **Working tree note (Verified):** unrelated dirty files exist (`docs/architecture.md`,
  `docs/progress.md`, `tests/db/*`, `tests/server/*`, untracked migrations). Rollback must be
  per-commit revert of `ui.ts`-only commits (§5), never a tree-wide checkout/reset.

## 1. Target shell DOM (post-integration)

Authority: `desktop-ui-spec.md` §2 (`:190-276`). Existing anchors are stable ids/classes
(spec `:665-667`); the landed shell already matches the tab set. **No Store/Automations tab in v1**
(spec `:37,646-649` — coordinator to confirm deferral).

```text
<body>
  <header class="site-header">                      ui.ts:38-44 (exists)
    brand-mark/brand-name · [tabs move here per spec §2.1] · status short text
    #core-status-pill #header-policy-chip #header-device-chip   ui.ts:41-43 (keep ids)
  </header>
  <nav class="tab-bar">                             ui.ts:45-51 (exists; decision D-A below)
    button.tab-button[data-tab=chat|threads|agents|tasks|settings][aria-controls=tab-*]
  </nav>
  <main class="shell" id=main>                      ui.ts:52 (exists)
    <h1>                                            ui.ts:53 — RETIRE from tabbed screens (spec:217-218,485-486)
    <section id="core-token-panel">                 ui.ts:56-67 (keep; hidden until token needed)
    <section class="tab-panel" id="tab-chat">       ui.ts:69-124
      <div class="chat-layout">                     ui.ts:71
        <aside class="chat-sidebar">                ui.ts:72-80  ← SIDEBAR fragment lands here
          #chat-new #chat-list-state #chat-list (open chats)
          #sidebar-sessions-state #sidebar-sessions-list (threads dup of Threads tab)
        </div>
        <div class="chat-main">                     ui.ts:81-122  ← MAIN fragment
          #chat-status-line :82 · #chat-transcript :83 (approval cards append here, :1388-1436)
          form#chat-form :84-121 composer (#chat-input/#chat-agent-*/#chat-mode/#chat-attach*)
        </div>
        <aside id="chat-changes-panel" hidden>      ← NEW right-panel fragment (see below)
      </div>
    </section>
    <section class="tab-panel" id="tab-threads">    ui.ts:126-138 (#sessions-list, #session-transcript*)
    <section class="tab-panel" id="tab-agents">     ui.ts:140-156 (#paired-content, #cloud-agents, #local-agents)
    <section class="tab-panel" id="tab-tasks">      ui.ts:158-195 (#task-form, #task-view, #tasks-list)
    <section class="tab-panel" id="tab-settings">   ui.ts:197-226 (facts #status-*; token footer :228 moves here)
  </main>
  <script src="/app.js" defer>                      ui.ts:230 (only script; CSP §6)
```

Where each spec fragment lands:

| Fragment | Lands at | Notes |
|---|---|---|
| Header tabs + status short text | `header.site-header:38` + `nav.tab-bar:45` merge | **Decision D-A (gate):** (i) keep separate `<nav>` strip (zero DOM churn, ids intact) vs (ii) move buttons into header per spec `:194`. Recommend (i) for step 1; (ii) is a cosmetic commit later. |
| Sidebar (280px ≥1100, 68px rail 900–1099, drawer ≤899) | `.chat-sidebar:72`, CSS `@media` bands replace `ui.ts:510-518` (spec `:186-188`) | **Decision D-B:** chat-local sidebar (today, lowest risk) vs persistent app sidebar across tabs (spec diagram `:196`). Recommend chat-local first; persistent promotion later requires moving `#chat-list/#sidebar-sessions-list` out of `#tab-chat` and touching `switchTab:2034-2043`. |
| Main chat column (≤46rem) | `.chat-layout:408-413` grid → `260px minmax(0,1fr)` today; widen measure `:245,309` | Composer stays inside `.chat-main:84-121`; spec composer anatomy `:264-276` is a restyle of existing controls, not new DOM. |
| Right panel “Changes” | **New** `<aside id="chat-changes-panel" hidden>` as 3rd grid child of `.chat-layout:71`; toggle = new `#chat-changes-toggle` beside `#chat-status-line:82`; ≥1100 inline 320px, 900–1099 overlay sheet, Esc closes + focus returns (spec `:212-214,237`) | Backend data missing (§3) — panel must ship with honest empty/unavailable state, or defer whole fragment. |
| Tabs panel bodies | Existing `#tab-*:69,126,140,158,197` | `switchTab:2039` hardcodes `["chat","threads","agents","tasks","settings"]` — extend in same commit as any new tab. |

## 2. Exact `ui.ts` edit map

Single-file delivery (Verified): `server.ts:67` imports the three constants; `server.ts:969-980`
serves them verbatim at `GET /`, `/app.js`, `/app.css`. No bundler, no asset files (`ui.ts:1-5`).
Concatenation = replace/insert **inside** each existing template literal; never add a 4th export
without also changing `server.ts:67,969-980` (separate commit, §4 step 0).

### 2.1 `SHELL_HTML` (`ui.ts:29-233`)

| Edit | Location | Kind |
|---|---|---|
| Retire h1 intro + honest-note | `:53-54` | replace (spec `:217-218`); keep honest where-it-runs copy per-tab |
| Header/tab merge (only if D-A(ii)) | `:38-51` | move |
| New right-panel aside + toggle button | after `.chat-main:122`, before `</div>:123`; toggle after `:82` | insert |
| Sidebar section labels/chips (approval-count badge) | `.chat-sidebar:74-79` | insert spans with new ids |
| Settings rows (Appearance honest row, shortcuts list) | inside `#tab-settings:197-226`, after `:212` panel | insert presentational only; no fake toggles (spec `:415-417`) |
| Token footer move | `:228` → end of `#tab-settings` | move |

### 2.2 `APP_CSS` (`ui.ts:235-523`)

- Tokens: extend `:root:235-246` with spec §1.1 proposed tokens (`--accent-soft`, `--danger-*`,
  `--success-*`, `--warn-*`, `--disabled`, `--user-bubble`; spec table `:54-65`). Any new hex must
  enter the measured contrast table (spec `:137-166`) — gate check.
- Layout: replace `.shell:309` measure and the 767/768 media queries `:510-518` with spec bands
  ≥1100 / 900–1099 / ≤899 / ≤560 (spec `:186-188`); `.chat-layout:408-413` gains 3rd column + overlay rules.
- New fragment classes (`.thread-row` evolution of `.session-open:334-347`, `.approval-card:471-477`
  retint to `--warn-bg`, changes-panel, drawer/rail, badge) appended **before** the final
  `@media (prefers-reduced-motion)` block `:520-522`, which must also kill new transitions
  (spec `:118-121`). Keep global `:focus-visible:496` untouched (spec `:122-128`).

### 2.3 `APP_JS` (`ui.ts:531-2206`) — section map (Verified)

| Section | Lines | Role |
|---|---|---|
| Token acquisition | 546-624 (`initCoreToken:598`, `withCoreToken:609`) | **must precede/run before any new fetch** |
| fetch/post/delete helpers | 646-661, 932-950, 952-969 | reuse; do not fork |
| Catalog/local agents | 690-765 | Agents tab |
| Sessions/threads | 767-930 | Threads tab + sidebar list |
| SSE over fetch | 971-1049 (`openSse:978`) | reuse for any new stream |
| Tasks | 1051-1236 | Tasks tab |
| Chat (incl. approvals :1388-1436, queue :2017-2030) | 1238-2030 | Chat tab |
| Tabs + desktop actions | 2032-2062 (`switchTab:2034`, listener :2045) | extend here for new tabs |
| Status render/load | 2064-2121 (`loadStatus:2098` calls loads :2116-2120) | hook new tab loads here |
| DOM wiring + boot | 2123-2206 (`initCoreToken(); loadStatus()` at :2203-2205) | new `byId(...).addEventListener` goes here |

Insert rules: (1) new fragment JS as a new section **after chat (:2030) and before tabs (:2032)**,
or immediately before wiring `:2123` — function declarations hoist, but any top-level `var` init
or listener registration must sit after its DOM exists (`<script defer>` at `:230` runs after parse).
(2) Boot calls append at `:2203-2205` **after** `initCoreToken()` (see §6 token order).
(3) Hard constraints from `:525-530`: no template literals/backticks/`${}`, no backslash escapes
(build newlines via `String.fromCharCode(10)` pattern `:534`), `textContent` only — never `innerHTML`
(asserted `local-core.test.ts:820`).

### 2.4 ID / global collisions to avoid

Existing HTML ids (reuse, never duplicate): `core-status-pill, header-policy-chip, header-device-chip,
core-token-{panel,heading,form,input,save,state}, tab-{chat,threads,agents,tasks,settings},
chat-{new,list-state,list,status-line,transcript,form,input,agent-select,agent-entry,mode,attach,
attach-note,attach-button,queue,steer,send,stop,undo,close,form-state}, sidebar-sessions-{state,list},
sessions-{state,list}, session-transcript{,-title,-note,-state}, session-messages,
agents-{note,heading}, paired-content, cloud-agents{,-state}, local-agents{,-state},
task-{form,input,agent,mode,start,form-state,view,status-line,stop,output-note,output}, tasks-{state,list},
status-{heading,summary,paired,cloud,cloud-url,policy-state,device-state,local-count,sessions-count,core-version},
not-paired{,-heading}, retry-button` (`ui.ts:38-228`).
New fragment DOM must use fresh namespaced ids (e.g. `chat-changes-*`, `approvals-badge`) — duplicate
ids silently break `byId:537-539` (first match wins).

Existing JS globals are classic-script top-level (no modules): `byId, setText, fetchJson, postJson,
deleteJson, renderList, openSse, loadStatus, renderStatus, switchTab, loadChats, loadSessions,
loadTasks, loadCloudAgents, loadLocalAgents` (`ui.ts:537-2121`). A fragment redeclaring any of these
silently overrides the incumbent. Prefix all new functions/vars (e.g. `cx*`) and grep before landing.

## 3. Backend prerequisites per fragment

Route inventory is `server.ts:718-980` (health :718, status :733, pair :757, agents proxy :762,
local-agents :767, sessions :776/:783, tasks :806-857, chat :864-967, shell :969-980).
Guards on every `/v1/*` except health: Host allowlist :652-657, mutation header :673-685,
core token :689-705.

| Fragment | Endpoint | Status |
|---|---|---|
| Header status / Settings facts | `GET /v1/status:733-755` (policy, device, tasks.running, chat.active) | **Exists.** `renderStatus:2066-2096` already renders policy/device. |
| Chat: create/list/detail/events/messages/approve/stop/undo/close | `POST|GET /v1/chat:864-871`, `GET .../:id:937-954`, `GET .../events:872-884`, `POST .../messages:885-897`, `.../approve:898-910`, `.../stop:911-923`, `.../undo:924-936`, `DELETE .../:id:955-967` | **Exists.** Approval card UI exists (`ui.ts:1388-1436`); decisions `once\|deny\|task\|project` map at `:1340-1346`. |
| Approval card enrichment (cwd, agent profile, scopeKey, affected resources) | — | **Missing/Unknown.** Harness view lacks cwd/profile (`desktop-interactions.md:557`); `risk` vocabulary unknown (spec `:658-659`). Omit-never-fake rows only. |
| Sidebar open-chats / threads lists | `GET /v1/chat:868`, `GET /v1/sessions:776-781`, `GET /v1/sessions/:id:783-800` | **Exists.** Merge/dedup rule unconfirmed (spec `:655-657`). |
| Agents tab (catalog + local) | `GET /v1/agents:762-765` proxy (`:1574+`, pairing+policy gated), `GET /v1/local-agents:767-770` | **Exists.** Catalog-name → chat `agentEntry` mapping **missing** (spec `:650-652`): local-projects picker safe today; do not invent catalog “Start chat”. |
| Tasks tab | `POST|GET /v1/tasks:806-813`, `GET .../events:814-826`, `POST .../stop:827-839`, `GET .../:id:840-857` | **Exists.** |
| Right-panel Changes (per-file rows, diffs) | — | **Missing: no journal-read route.** Only counts exist: task `journalChanged` (`ui.ts:1076-1077`), chat-result count via `journalChangedOf:1282-1290`. Undo exists (`/undo:924`) but per-file/diff rows cannot render honestly. Ship unavailable-state copy (spec `:395-398`) or defer fragment. |
| Automations / Store tabs | — | **Missing entirely** (no routes; spec `:646-649` unresolved). No tab, no shell fragment, until backend + coordinator decision. |
| Settings writes (notification toggles, remembered-approvals list/revoke, project trust, appearance/dark, Enter-send setting) | — | **Missing.** No `/v1/settings|trust` routes in `server.ts:718-980`. Spec forbids decorative toggles (`desktop-ui-spec.md:415-417`; interactions S-36–S-52 are target copy). Enter-send/draft/history are client-only feasible; `@`-mention file listing has **no endpoint** (only project list `:767`). |
| Edit-then-approve (`E`) | — | **Missing server rebind** (interactions `:555` §7.1). Ship without it rather than a fake editor. |
| Queue | client queue exists (`ui.ts:2017-2030`, flush `:1476-1482`); server busy=409 (`chat.ts` per spec `:31`) | **Partial.** Interactions D4 target (queue primary) drifts from shipped steer/queue hybrid — coordinator pick (§6). |

## 4. Integration sequence (one commit per step, verify each)

Commands (Verified `services/local-core/package.json:11-14`): `pnpm --filter @agentstore/local-core typecheck|test|build`
(`tsc --noEmit`, `vitest run`, `tsc -p tsconfig.build.json`); desktop: `apps/desktop/package.json:9-12`
(`build`, `start` = tsc + `electron .`, `typecheck`, `test`).

| Step | Change (ui.ts only unless noted) | Verification before next step |
|---|---|---|
| 0. Baseline | none | `git status` record dirty set; run typecheck+test+build green; Electron launch via desktop `start`; screenshot all 5 tabs at 1280 (spec §6 `:604-605`) as before-state |
| 1. Tokens + CSS bands | `:root` tokens, media-query replacement, restyle existing classes; retire h1 `:53-54` | typecheck/test/build; screenshots 1280/1024/900/768/375 all tabs; contrast re-run for any new hex |
| 2. Header/sidebar restyle | D-A(i) keep nav strip; sidebar rail/drawer CSS for `.chat-sidebar`; approval badge span | typecheck/test/build; Electron launch; keyboard walk (spec `:626-638`); drawer Esc/focus-return at 768/375 |
| 3. Approval card alignment | retint `.approval-card`, deny-default focus + Enter=deny interception, resolved-collapse (interactions D1/D2 §1.3/§1.5 vs shipped `:1388-1436`) | typecheck/test/build; fixture approval pending→allowed/denied screenshots; keyboard: focus lands on Deny, Enter denies, Space approves via focused button |
| 4. Right-panel Changes shell | new aside+toggle+overlay CSS; JS section before `:2032`; panel renders count-only/unavailable state until journal-read endpoint exists | typecheck/test/build; screenshots open/closed at 1280 (inline) + 1024 (overlay, Esc closes, focus returns); journal-absent copy visible |
| 5. Settings/Threads/Agents/Tasks polish | settings rows from `/v1/status` only; per-panel retry buttons; row chips (`Archived` not `[archived]`, `ui.ts:820` today) | typecheck/test/build; unpaired + cloud-down + empty states per tab (served shell, stub cloud if needed); no-response-when-unpaired regressions |
| 6. Missing-backend fragments | **Gate-stopped:** journal-read endpoint (server.ts + tests, own commit), Automations/Store decision, settings-write backend, edit-then-approve rebind | each needs its own backend commit + endpoint tests before any ui.ts wiring; do not land UI first |
| 7. Final gate | remove one decoration; full pass | full typecheck/test/build (core + desktop); Electron launch; screenshots 1280/1024/900/768/375 × 5 tabs incl. loading/empty/error/offline/approval states; hostile self-review of diff |

Per-step shell smoke (cheap, catches CSP/token breaks early): `GET /` 200 with CSP header,
`GET /app.js` no syntax error in Electron console, core-token prompt appears only when required,
chat create→send→result round-trip on a paired/dev core.

## 5. Rollback plan

- Every step above is a single `ui.ts`-only commit (step 6 backend commits separate, server+tests).
  Rollback per step = `git revert <step-sha>`; steps are order-independent except 4 (depends on 1 CSS) and 6 (depends on its backend commit — revert UI wiring first, then endpoint).
- Never `git reset --hard` / `checkout -- .`: the tree carries unrelated dirty files (§0). If a step
  must be backed out before commit, `git checkout -- services/local-core/src/ui.ts` touches only this file (verify with `git status` first).
- No data migration, no persisted-state change in steps 1–5 (sessionStorage token key unchanged,
  `ui.ts:548`); rollback needs no data restore. Step 6 endpoint commits must state their own rollback (additive route = revert-safe).
- After any revert: re-run typecheck+test and the step-0 smoke; confirm tab screenshots match baseline.

## 6. Risks

- **CSP (Verified `server.ts:70-71`, applied `:217-229`):** `script-src 'self'; style-src 'self'`
  — inline `<script>`, inline `style=` attributes, external fonts/images, and `innerHTML`-injected
  markup are blocked or banned. Fragments ported from component frameworks must be flattened to the
  `textContent` + `/app.js`/`/app.css` model; `img-src 'self' data:` is the only image allowance.
  Test asserts `script-src 'self'` (`local-core.test.ts:785`) and no bare `<script>` (`:779`).
- **Token acquisition order:** boot is `initCoreToken(); loadStatus()` (`ui.ts:2203-2205`); the bridge
  path is async (`bridgeCoreToken:577-596` — `.then` → store → `loadStatus`). New fragment init placed
  before token resolution, or outside the `loadStatus:2098-2121` chain (which triggers
  `loadSessions/loadTasks/loadChats:2116-2120`), fires unauthenticated fetches → 401 → token prompt
  flash (`noteTokenError:617-624`). Wire new loads into `loadStatus` or gate on the same resolved path.
- **EventSource → fetch-SSE migration points:** already migrated — `openSse:978-1049` (token header via
  `withCoreToken:998`, AbortController close :988-993). Server emitters: tasks `server.ts:1131-1204`,
  chat `:1392-1460`. Any new stream must reuse `openSse`; `new EventSource` cannot send
  `x-agentstore-core-token` and is test-banned (`local-core.test.ts:795`). Replay-on-subscribe semantics
  (`ui.ts:1570-1572`) mean re-opening a chat rebuilds from buffer — fragments must not also append history.
- **Test string assertions to update (Verified `services/local-core/test/local-core.test.ts:770-826`):**
  h1/honest-note copy `:775-777` (breaks if `:53-54` retired — update in same commit), `<script src="/app.js">`
  `:778`, pair command `:780`, token strings `:786-799`, endpoint strings `:802-804`, per-tab
  `data-tab`/`id="tab-*"` loop `:807-810`, chat ids `:811-814`, `/v1/chat` + `Resume in chat` +
  `agentstore-desktop` + `Steer (stop + send)` `:816-819`, `not.toContain("innerHTML")` `:820`, `.panel` CSS `:825`.
  Renaming any asserted id/copy without updating this block goes red — by design; update assertions
  only where the step intentionally changes the contract, never to mask a regression.
- **Spec/code drift:** interactions spec assumes approvals via `Y/N/T/P` single keys and Enter=deny
  (D2); shipped card (`ui.ts:1420-1431`) renders scope buttons in arrival order with no key handler or
  deny-focus. Step 3 must reconcile deliberately — the single-letter guard (pending + focus-in-card,
  interactions `:157`) is test-required; a naive global keydown approves while typing.
- **Menu-action surface:** page listener handles `new-chat|focus-composer|reload` (`ui.ts:2045-2062`,
  origin-checked), but desktop forwards only `new-chat|focus-composer` (`apps/desktop/src/lib.ts:305`,
  `preload.ts:46`, `main.ts:266,271`). New menu actions need coordinated changes in all three + `ui.ts`.
- **Electron bounds:** window 1280×820 default / 900×600 min (`lib.ts:335-337`) — the 900–1099 rail/overlay
  band is not optional polish; below 900 the shell is browser-only (spec `:181-184`).
- **Unknowns carried, not hidden:** journal-read completeness (spec `:660-661`), harness `risk` vocabulary
  (`:658-659`), catalog→`agentEntry` mapping (`:650-652`), dark mode (`:662`, interactions `:559`),
  paste/draft thresholds (interactions `:561`). Each gates its fragment (§4 step 6), not the restyle steps.
