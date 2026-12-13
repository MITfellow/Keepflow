# Home (Chat tab) accessibility audit — source only

- **Date:** 2026-12-13. **Scope:** `services/local-core/src/ui.ts` (`SHELL_HTML`/`APP_CSS`, 2,423 lines at snapshot) plus the fragments that render on Home: `ui-fragments/sidebar-threads.ts` (637), `composer.ts` (872), `header-pickers.ts` (514), `keyboard.ts` (559), `empty-states.ts` (328). Adjacent wired fragments (`transcript.ts`, approvals) are cited only where they sit in Home's focus order. No code edited, no server/browser run.
- **Labels:** **Observed** = read directly in source / computed today. **Inferred** = follows from cited code (incl. standard AT/CSS semantics). **Unknown** = needs a rendered browser + screen-reader run; listed in §8.
- **Supersedes, for Home, parts of `a11y.md` (2026-12-12):** that snapshot predates fragment integration. Skip link, transcript `tabindex="0"`, dialog trap and dark tokens now exist in source (below); older failures are **not** re-claimed. Items still open are re-derived here with current lines.
- **Contrast method (Observed):** recomputed 2026-12-13 with `py -3` inline WCAG relative-luminance script over the hex tokens in `ui.ts:255-282` and fragment fallbacks. Ratios rounded to 2dp. Thresholds: AA normal text ≥4.5:1 (nearly all Home text is 11–13px, i.e. normal text), large text / non-text UI ≥3:1.
- **Snapshot note (Observed):** additional `ui-fragments/home-*.ts` files exist in the directory but are **not** imported by `ui.ts:29-40` at this snapshot; they are not credited anywhere below. Line numbers are this snapshot's — fragments were being edited concurrently, so re-verify before fixing.

## Verdict

Home is operable by keyboard and most text contrast passes in both themes, but it is **not yet WCAG 2.2 AA-clean**: dark-mode fallback colours make mention labels, drag-over state and primary-button hover unreadable (computed, §3); the character counter is a live region that updates on every keystroke (§5); the visible current-thread title is a `<span>`, not a heading, and sidebar `h3/h4`s precede the `h1` in the outline (§4); primary controls are systematically 24–40px against the 44px floor (§2). The shortcuts dialog trap itself is sound in source (§6).

## 1. Focus order on Home (Observed, DOM order in `SHELL_HTML` + inserted fragments)

Sequential (Tab) order, initial Home = Chat tab active, other panels `hidden`:

| # | Stop | Source |
|---|---|---|
| 1 | Skip link → `#main` (visible only on focus) | `ui.ts:51`, CSS `ui.ts:628-629` |
| — | Sidebar brand: **not focusable** (`<span>`, SVG `aria-hidden="true"`); container is an Electron drag region (`-webkit-app-region: drag`, `ui.ts:304`) | `ui.ts:54-57` |
| 2–6 | Primary nav: Chat, Threads, Agents, Tasks, Settings — all five are plain `<button>`s (see §4/HOME-05) | `ui.ts:58-64` |
| 7 | **New chat** | `sidebar-threads.ts:50` |
| 8 | **Search threads** input (`type="search"`, label `for=`) | `sidebar-threads.ts:52-53` |
| 9… | Open chats: per chat an open-button then a **Close** button (rendered rows) | render `ui.ts:1727-1746`; mock row `sidebar-threads.ts:60` |
| 10… | Threads: per project group a toggle button inside `<h4>`, then per thread open-button + **Resume in chat** button | render `ui.ts:1035-1082`; mock `sidebar-threads.ts:75-110` |
| — | Sidebar status spans (core pill, policy/device chips): not focusable; the pill is a live region (§5) | `ui.ts:67-69` |
| — | `<main tabindex="-1">` is the skip target only, not a Tab stop; no `aria-label` | `ui.ts:72` |
| 11… | Thread header: thread-title `<span>` not focusable (`header-pickers.ts:62`); header agent/model `<select>`s are **`display:none`** in the shell, so they are skipped entirely (`ui.ts:337`); info chips are spans (`header-pickers.ts:80-83`). First real stops: **Stop, Undo, Close chat, Changes** | `ui.ts:94-97` |
| 12 | Transcript `div[tabindex="0"]` (scrollable `role="log"`) — good, keyboard-scrollable | `ui.ts:101` |
| 13 | "↓ Latest" pill — only when unhidden after scrolling away from bottom | `ui.ts:102`; CSS `transcript.ts:229-245` |
| 14 | Approval card buttons, if a card is present (between transcript and composer) | `ui.ts:104` inserts approvals; dynamic buttons in `approvals.ts` (adjacent, out of scoped set) |
| 15 | Composer textarea `#chat-input` | `ui.ts:108` |
| 16 | [If attachments/pasted blocks exist] chip-remove ×24px and paste-toggle buttons, in that DOM position | `composer.ts:77-85`; created `composer.ts:269-277,350-367` |
| — | Mention listbox options are **not** Tab stops; selection is via `aria-activedescendant` on the textarea, ArrowUp/Down wraps, Enter inserts, Esc dismisses | `composer.ts:666-689` (handler), `:604-609` (activedescendant) |
| 17 | Attach-files `+` button (`aria-label="Attach files"`) | `ui.ts:114` |
| 18 | Agent select → Agent entry input → Mode select | `ui.ts:118,122,126` |
| 19 | [Busy only] Queue, Steer (hidden otherwise); then **Send** (`aria-label="Send message"`) | `ui.ts:136-138` |
| 20 | Home suggestion buttons — only while transcript is empty (`:has(#chat-transcript-empty)` shows the row); they come **after** Send in both DOM and visual order | `ui.ts:143-147,531-533` |
| 21 | Changes panel controls, if the panel is opened (aside after chat-main) | `ui.ts:149` |

Notes:

- **Observed:** the hypothesised order (skip → brand → tabs → New chat → search → open chats → threads → status → thread header → transcript → composer) is correct except: brand is not a stop; header-pickers selects drop out (`display:none`); approvals can intervene between transcript and composer; home suggestions follow the composer.
- **Observed:** at ≤860px the sidebar stacks above main (`ui.ts:614-620`) with DOM order unchanged — the full sidebar (tabs, lists, per-row buttons) must be tabbed through before the composer on narrow windows. Cmd/Ctrl+K (search-or-composer, `keyboard.ts:499-503`) and Cmd/Ctrl+Shift+O (new chat, `keyboard.ts:493-497`) are the only shortcuts past it; whether Electron menu accelerators duplicate these chords is **Unknown** (not re-litigated here).
- **Inferred:** skip-link activation lands focus on `<main>`; the next Tab is Stop (header selects hidden), not the composer or thread title — acceptable "skip to main" pattern, but the primary Home task (type a message) is still many stops away.

## 2. Target sizes — interactive elements under 44px (Observed, CSS declarations)

Project floor applied: 44px (WCAG 2.5.8 AA minimum is 24px; every item below is ≥24px in its declared dimension **except** none observed under 24 — so most pass AA size but fail the 44px floor and 2.5.5 AAA; 24px-high full-width rows may still fail 2.5.8 spacing, **Unknown** until rendered measurement).

| Element | Size | Source | Owner |
|---|---|---|---|
| Tab buttons in sidebar (overrides 44px base `ui.ts:385`) | `min-height:36px` | `ui.ts:358` | Coordinator |
| New chat | `height/min-height:40px` | `sidebar-threads.ts:136-137` | sidebar-threads |
| Search threads input | `36px` | `sidebar-threads.ts:170-171` | sidebar-threads |
| Project-group toggle (in `<h4>`) | `min-height:24px` | `sidebar-threads.ts:248` | sidebar-threads |
| Sidebar thread row `<li>` / open-button inside it | li `min-height:36px`; button `min-height:24px` | `sidebar-threads.ts:290`, `:345` | sidebar-threads |
| Resume in chat (also flat-list `.resume-button`) | `min-height:32px` | `sidebar-threads.ts:424`, `:452,459` | sidebar-threads |
| Open-chat rows rendered by shell JS keep base `.session-open` 44px (`ui.ts:428`) inside 36px li — rendered height **Unknown** | — | `ui.ts:428`; `sidebar-threads.ts:290` | Coordinator |
| Stop / Undo / Close chat | `min-height:32px` | `ui.ts:335` | Coordinator |
| Changes toggle | `min-height:32px` | `ui.ts:333` | Coordinator |
| Home suggestion buttons | `min-height:36px` | `ui.ts:532` | Coordinator |
| Latest pill (transcript) | `height:32px` | `transcript.ts:234-235` | transcript (adjacent) |
| Attach button `+` | `36×36px` | `composer.ts:107` | composer |
| Send button `↑` | `36×36px` | `composer.ts:108` | composer |
| Agent select, Mode select, Agent entry (composer pills) | `height/min-height:32px` | `composer.ts:98,101` | composer |
| Queue / Steer (when shown in `.chat-actions`) | `32px` | `composer.ts:109` | composer |
| Attachment/paste chip-remove `×` | `24×24px` | `composer.ts:130`; created `composer.ts:271,361` | composer |
| Paste-block toggle | `min-height:24px` | `composer.ts:132` | composer |
| Mention options (pointer-only; keyboard via activedescendant) | `min-height:32px` | `composer.ts:135` | composer |
| Header agent/model selects — **currently `display:none`**, would be 32px if re-enabled | `height:32px` | `header-pickers.ts:151`; hidden `ui.ts:337` | header-pickers/Coordinator |

Excluded (not interactive): sidebar status pill/chips forced to 28px (`ui.ts:317-318` overrides the 44px `.status-pill` at `ui.ts:367`), header info chips 28px (`header-pickers.ts:176`), thread-title span 32px (`header-pickers.ts:113`) — small *text*, but not targets.

Passing at 44px+: base `.button`/`field` controls (`ui.ts:484,452`), transcript `<details><summary>` (`ui.ts:570`), keyboard-dialog Close (`keyboard.ts:114`), empty-state action (`empty-states.ts:171`, `2.75rem`).

Deliberate-density comments acknowledge the tradeoff (`sidebar-threads.ts:119-120`, `composer.ts:31-33`) — **Observed**; the audit recommendation is to record that as an explicit owner exception or raise primary controls (Send, Attach, New chat, search, Stop/Undo/Close) to 44px first. Rendered sizes (padding/text growth, zoom) are **Unknown** — no browser run.

## 3. Contrast (Observed, recomputed `py -3`)

Tokens: light `ui.ts:255-268`; dark `ui.ts:270-282`.

| Pair | Light | Dark | 4.5:1 text / 3:1 UI |
|---|---:|---:|---|
| `--ink` on `--paper` | 16.83 | 15.46 | PASS |
| `--ink` on `--inset` / sidebar bg | 15.46 | 12.80 / 16.44 | PASS |
| `--muted` on `--paper` | 7.91 | 7.61 | PASS |
| `--muted` on `--inset` | 7.26 | 6.30 | PASS |
| `--muted` on sidebar | 7.26 | 8.10 | PASS |
| `--accent` (links, focus ring) on `--paper` | 5.57 | 7.47 | PASS text + UI |
| `--accent` on `--inset` | 5.11 | 6.19 | PASS |
| `--danger-ink` on `--paper` / `--inset` | 6.54 / 6.00 | 7.37 / 6.10 | PASS |
| Primary button: `--paper` text on `--ink` | 16.83 | 15.46 | PASS |
| **Primary hover: text on hardcoded `#3a3a3c`** (`ui.ts:496`) | 11.35 | **1.48** | **FAIL dark** — `--paper` is `#1d1d1f` in dark, hover bg stays `#3a3a3c` |
| Disabled button text `#6e6e73` on `--paper` (`ui.ts:497`) | 5.07 | (dark overridden to `--muted`, `ui.ts:284`) | PASS (inactive exempt regardless) |
| Mention label: `--accent` on `--accent-soft` fallback `#e8f1fb`/`#e9eefc` (`composer.ts:137`) — **`--accent-soft` is defined in neither theme root** (grep: only these fallbacks) | 4.88 / 4.80 | **1.97 / 1.94** | light PASS (narrow); **FAIL dark** |
| Composer drag-over: `--ink` on fallback `#e8f1fb` (`composer.ts:89`) | 14.75 | **1.05** | **FAIL dark** (text effectively invisible while dragging files) |
| `--border-strong` UI boundary on `--paper` / `--inset` | 3.62 / 3.33 | 5.87 / 4.86 | PASS ≥3:1 (barely, light-on-inset) |
| `--border` on `--paper` / `--inset` | 1.51 / 1.38 | 3.32 / 2.75 | **FAIL <3:1 light**; dark fails on inset |
| Pill boundary where border is `transparent` and only `--inset` bg separates pill from `--paper` card | 1.09 | 1.21 | **FAIL as sole boundary** (composer pills `composer.ts:98,101`; header selects `header-pickers.ts:155`) |
| Header model select disabled: `--muted` at `opacity:.65` blended on `--inset` (`header-pickers.ts:166-168`) | 3.16 blended | 3.54 blended | inactive-exempt; note only (also unreachable, §2) |
| Sidebar dot (6px, `aria-hidden`, status text beside it) accent/muted on sidebar | — | — | decorative; status is also text (`sidebar-threads.ts:64,82`) — OK |

Focus ring passes everywhere: 3px `--accent` outline (`ui.ts:600`, repeated per fragment) ≥5.11:1 on the surfaces above. Placeholder text uses `--muted` (`sidebar-threads.ts:182`, `composer.ts:93,102`) — same ratios as muted rows, PASS if opacity is not reduced by UA defaults (**Unknown** per-browser).

## 4. Headings and landmarks (Observed)

DOM heading order on initial Home (sidebar precedes `main`):

1. `h3` "Open chats" (`sidebar-threads.ts:56`), `h3` "Threads" (`:71`), `h4` project groups wrapping toggle buttons (`:75,100`; rendered `ui.ts:1035-1044`) — **all before the `h1`**;
2. `h1.visually-hidden` "AgentStore Desktop" (`ui.ts:73`);
3. `h2#core-token-heading` in the hidden token panel (`ui.ts:76`, skipped while hidden);
4. `h2#chat-heading.visually-hidden` "Chat", labelling `section#tab-chat` (`ui.ts:88-89`);
5. **Current thread title is `<span id="dx-header-thread-title" aria-live="polite">`** — visually the page's main title (15px/600, `header-pickers.ts:62,110-123`), set via `dxSetThreadTitle` (`header-pickers.ts:378-385`, called `ui.ts:1780-1781`). It is **not a heading**: heading-navigation users get "Chat" (hidden h2), never the thread name; the live span announces changes but carries no heading semantics.
6. Shortcuts dialog `h2` (`keyboard.ts:27`) sits after `main` (`ui.ts:249`) — fine when open.
7. Hidden tab panels contain further `h2/h3`s (`ui.ts:155,169,178,203,217,233,240` + fragment headings); with `display:none` they should be absent from the a11y tree (**Inferred**; SR-confirm = Unknown).

Other Observed issues in this area:

- **Tabs pattern incomplete:** `<nav aria-label="Primary sections">` buttons carry `aria-selected`/`aria-controls` (`ui.ts:58-64`) but there is no `role="tablist/tab/tabpanel"`, no roving tabindex, and no Arrow/Home/End handling in `keyboard.ts`. `aria-selected` on a plain button is invalid/misleading ARIA (**Inferred** AT behaviour varies). Owner: Coordinator (choose APG tabs or `aria-current="page"` nav buttons and implement one).
- **Identical accessible names:** every rendered Resume button reads exactly "Resume in chat" (`ui.ts:1078`) and every open-chat Close reads "Close" (`ui.ts:1742`); open-chat buttons are named from the agent entry + status/date, not a chat title (`ui.ts:1730-1734`). In a screen-reader button list these rows are indistinguishable. Owner: Coordinator (rendering in `ui.ts` APP_JS), with sidebar-threads CSS unaffected.
- Empty-state fragment renders its title as `<p class="dx-empty-title">`, not a heading (`empty-states.ts:278-281`), and creates no live region — if the coordinator calls `dxShowEmptyState` on Home, arrival is silent unless focus is moved there. There is **no call site in `ui.ts` today** (only import/CSS/JS wiring `ui.ts:35,638,2289`) — **Observed** absence.
- Transcript empty copy conflicts: shell CSS hides the text (`font-size:0`) and shows "What should we work on?" via `::after` (`ui.ts:527-528`), while later-loaded transcript CSS re-declares `.dx-transcript-empty` at 12px muted (`transcript.ts:66`). Cascade winner and what AT actually reads (DOM text vs generated content) are **Unknown** without a render; either way visual and accessible text diverge. Owner: Coordinator.

## 5. Live regions on Home (Observed source count)

**9 active on initial Home:**

| Region | Kind | Source | Update pattern |
|---|---|---|---|
| `#core-status-pill` | `role=status` | `ui.ts:67` | pairing changes |
| `#chat-list-state` | `role=status` | `sidebar-threads.ts:57` | open-chats load/empty/error |
| `#sidebar-sessions-state` | `role=status` | `sidebar-threads.ts:72` | threads load/error (same error text also written to Threads-tab `#sessions-state`, `ui.ts:1091-1092` — duplicated while that panel is hidden) |
| `#dx-header-thread-title` | `aria-live=polite` span (no role) | `header-pickers.ts:62` | thread title changes |
| `#chat-status-line` | `role=status` | `ui.ts:99` | run/chat state, agent-set confirmations |
| `#chat-transcript` | `role=log` (implicit polite) | `ui.ts:101` | every appended message/tool line |
| `#composer-char-count` | `role=status` | `composer.ts:83` | **every keystroke** — `updateCharCount` on input (`composer.ts:440-453,769-772`) |
| `#chat-attach-note` | `role=status` | `ui.ts:112` | attach/remove |
| `#chat-form-state` | `role=status` | `ui.ts:141` | send/queue/start errors |

Plus, present-but-hidden/dynamic: `#dx-side-empty` `role=status[hidden]` (`sidebar-threads.ts:116`); approvals empty line `role=status` (`approvals.ts:92`, its section is `display:none` when empty, `ui.ts:644`) replaced dynamically by `role=alert` + status badge on arrival (`approvals.ts:404,427,495` — adjacent fragment). Static DOM total incl. hidden panels ≈31 live nodes (shell 13 `aria-live` attrs in `ui.ts` + implicit log, sidebar 3, header 1, composer 1, hidden-panel fragments: threads-search 1, diffs 1, agents-view 3, settings 3, tasks-activity 3, approvals-empty 1). Hidden-panel regions should be inert (**Inferred**); exact announcement behaviour per SR is **Unknown**.

Worst offender is the char counter: a polite region whose text changes on every keystroke will queue/interrupt speech in most SRs (**Inferred**; verify per SR in §8). Fix (Owner: composer): remove `role=status`/`aria-live` (keep it a plain visible count, optionally `aria-describedby` target), and announce only limit-crossing via `#chat-form-state`. Coordinator should also pick one announcer per concern (status-line vs form-state vs transcript log) — three regions currently report overlapping run state.

## 6. Keyboard traps — shortcuts dialog (Observed)

Sound in source; no trap *failure* found, residuals are polish:

- Good: `role="dialog" aria-modal="true" aria-labelledby` → dialog title `h2` (`keyboard.ts:26-27`); open saves `activeElement` and focuses Close (`keyboard.ts:207-216`); close restores it if still in DOM (`:218-225`); Esc closes (`:465-466`); backdrop click closes (`:542-544`); Tab/Shift+Tab trapped by collecting panel focusables and wrapping (`:237-281`, invoked document-level `:476-481` and panel-level `:545-548`, with `defaultPrevented` stand-down `:458` preventing double handling).
- Residuals: (a) background is not `inert` — containment relies solely on the Tab keydown trap + `aria-modal`; pointer is covered by the full-screen backdrop (`keyboard.ts:61-70`), but programmatic/browsing-mode access is **Unknown**. (b) Focus lands on the Close button, so some SRs announce the button before/without the dialog label (**Unknown**, test). (c) `trapFocusables` unconditionally appends the Close button even if hidden/disabled (`keyboard.ts:256-257`) — edge case only. (d) There is **no visible trigger** for the dialog anywhere in the shell — only `?` when not typing (`keyboard.ts:513-519`); voice-control and SR users who cannot type `?` cannot discover/open it. Owner: keyboard (add a labelled button, e.g. in Settings/footer — Coordinator placement).
- Adjacent risk (Owner: keyboard): global Esc with no dialog/menu open **blurs the currently focused element** (`keyboard.ts:468-472`), dropping SR/keyboard focus to `<body>` from any control, not just text boxes. The dialog copy documents this only as "leave the box you are typing in" (`keyboard.ts:47`).
- Mention listbox (`composer.ts:80,571-689`) is the other Home "trap-like" widget: correctly **not** modal — focus stays in the textarea, Arrow keys move `aria-activedescendant`, Esc dismisses and returns key handling to the textarea. Whether NVDA/JAWS/VoiceOver announce the active option reliably is **Unknown** (§8).

## 7. Reduced motion (Observed)

- Global guard covers **scroll-behavior only**: `@media (prefers-reduced-motion: reduce){ *{scroll-behavior:auto !important} }` (`ui.ts:646-648`). It does not kill transitions/animations generally.
- Scoped Home motion inventory: the only transition in scoped Home CSS is the sidebar Resume opacity fade, and it *is* covered (`sidebar-threads.ts:437` → reduce block `:470-474`). Transcript pill has a reduce rule but declares no transition (`transcript.ts:252-255`). Composer, header-pickers, keyboard and empty-states declare **no** transition/animation at all (grep=0) — nothing to suppress today.
- Programmatic scrolling is instant `scrollTop=` assignment (`ui.ts:1425`, `transcript.ts:391,561`) and one `scrollIntoView({block:"nearest"})` without `behavior:"smooth"` (`ui.ts:1554-1555`), which inherits the CSS scroll-behavior above — covered.
- Verdict: **adequate for today's Home CSS (Observed), fragile for tomorrow** — any fragment adding a transition escapes the global rule. Fix (Owner: Coordinator): extend the reduce block to `*,*::before,*::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}` before further motion ships. (Out-of-scope note: tasks-activity's infinite pulse, `tasks-activity.ts:172`, does have its own reduce rule `:281-283`.)

## 8. Unknown — needs rendered browser + SR run (not claimed)

1. NVDA/JAWS/VoiceOver: char-counter chatter (§5), thread-title span announcements, dialog label-vs-Close focus order (§6), mention `aria-activedescendant` announcements, whether hidden-panel live regions stay silent, `role=log` verbosity while streaming.
2. Rendered target sizes at 375/768/1280 and 200% zoom (esp. `.session-open` in 36px rows, pill widths for long agent names), and 2.5.8 spacing around 24px controls.
3. Transcript empty-state cascade winner (§4) — screenshot + accessibility-tree dump.
4. Dark-theme rendering of the §3 FAIL pairs (confirm `--accent-soft` truly unset, primary hover) and Windows forced-colors behaviour for the focus ring/borders.
5. Electron: `-webkit-app-region: drag` areas (`ui.ts:304,328`) vs voice-control/SR "click" on the thread title and chips; Mod+Shift+O/Mod+K delivered both by menu and page?
6. Focus visibility when focus is moved programmatically (new chat → composer) — `:focus-visible` heuristics per browser (**Inferred** risk, `ui.ts:600`).

## 9. Severity-ordered findings + owners

| ID | Sev | Finding | Fix | Owner |
|---|---|---|---|---|
| HOME-01 | **High** | Dark `--accent-soft` undefined → light fallback: mention label 1.94–1.97:1, drag-over text 1.05:1; primary-button hover `#3a3a3c` hardcoded → 1.48:1 dark (§3) | Define `--accent-soft` (dark value) in both `:root` blocks; make hover a token/theme-aware pair; re-run §3 gate | Coordinator (`ui.ts` tokens) + composer (fallbacks) |
| HOME-02 | **High** | Char counter is `role=status` updated per keystroke; 9 active live regions compete, 3 report overlapping run state (§5) | De-live the counter; announce limit-crossing only; one announcer per concern | composer + Coordinator |
| HOME-03 | **High** | Thread title is a live `<span>`, not a heading; sidebar `h3/h4` precede `h1` in outline (§4) | Make `#dx-header-thread-title` an `h2` (or swap: h1 = thread title, h2 = "Chat" section label) and renumber sidebar headings to sit under h1; keep `aria-live` off the heading if status-line announces title changes | header-pickers + Coordinator/sidebar-threads |
| HOME-04 | Med-High | Identical button names: "Resume in chat" ×N, "Close" ×N; open-chat buttons named by agent entry, not title (§4) | `aria-label="Resume in chat: <title>, <project>, <date>"`, `"Close chat: <…>"`, title-first open-button names at render | Coordinator (renderers in `ui.ts`) |
| HOME-05 | Medium | Tabs ARIA hybrid: `aria-selected` buttons, no tab roles/roving/arrows (§4) | Implement APG tabs fully, or demote to nav buttons with `aria-current="page"` — pick one in `switchTab` | Coordinator (+ keyboard for arrows if tabs) |
| HOME-06 | Medium | Sub-44 targets on primary path: Send/Attach 36px, pills/Stop/Undo/Close/Changes/Resume 32px, group toggles & chip-remove 24px, New chat 40px, search 36px (§2) | Raise primary controls to 44px; or record explicit density exception per element with 2.5.8 spacing proof | composer, sidebar-threads, Coordinator, transcript |
| HOME-07 | Medium | Component boundaries below 3:1: light `--border` 1.38–1.51:1 (search input, sidebar edges); transparent-border pills separated only by 1.09–1.21:1 inset-vs-paper (§3) | Use `--border-strong` for input/pill boundaries (≥3:1 pairs in §3); keep `--border` decorative-only | Coordinator + composer/header-pickers/sidebar-threads |
| HOME-08 | Medium | Resume buttons are `opacity:0` until row hover/`focus-within` — invisible Tab stops for sighted keyboard users until landed on; 32px (§2) | Always-visible at reduced opacity, or reveal on any row focus (already `:focus-within`, `sidebar-threads.ts:440-444`) **plus** a visible affordance before focus; pair with HOME-04 labels | sidebar-threads |
| HOME-09 | Med-Low | Empty-state fragment: title is `<p>`, no live region, no Home call site; transcript empty CSS conflict (visual ≠ accessible text) (§4) | Fragment: render title as heading level passed by host (or `role=status` host guidance); Coordinator: pick one empty-copy source, delete the losing rule | empty-states + Coordinator |
| HOME-10 | Low-Med | Dialog: no `inert` background, focus→Close first, no visible opener; global Esc blurs any focused control (§6) | Add labelled "Keyboard shortcuts" button; consider `inert` on shell while open; scope Esc-blur to text inputs | keyboard (+ Coordinator placement) |
| HOME-11 | Low | Header-pickers selects unreachable (`display:none`, `ui.ts:337`) yet fully wired; chip explanations only in `title=` (`header-pickers.ts:80-83`) — invisible to touch/SR | Either remove the hidden select wiring or unhide at 44px; move chip meaning into visible/`aria-describedby` text | Coordinator + header-pickers |
| HOME-12 | Low | Reduced-motion global rule covers scroll only; adequate today (sole Home transition is covered), fragile for new motion (§7) | Extend global reduce block to transition/animation kill-switch | Coordinator |
| HOME-13 | Low | Skip link lands on unlabelled `<main>`; brand is inert text; sidebar (≤860px) must be traversed before composer (§1) | `aria-label` on main optional; document Mod+K path in shortcuts dialog (already `keyboard.ts:34-35`); consider skip-to-composer link only if SR tests show cost | Coordinator |

**Verified positives (keep):** skip link + `main[tabindex=-1]` (`ui.ts:51,72`); global 3px `:focus-visible` ring, no `outline:none` (`ui.ts:600`); transcript keyboard-scrollable `tabindex=0` (`ui.ts:101`); every Home control has a `<label for>` or `aria-label` (`ui.ts:107-125`, `sidebar-threads.ts:52`, `header-pickers.ts:66,70-71`); visible text on icon buttons (`+`, `↑` carry `aria-label`, `ui.ts:114,138`); status dots are `aria-hidden` with text twins (`sidebar-threads.ts:64,396-413`); dialog store/restore/trap mechanics (§6); tab panel switching uses `hidden` so inactive panels leave tab order (`ui.ts:153-244`); no `maximum-scale`/`user-scalable=no` (`ui.ts:46`).

*End. Evidence basis: full read of `ui.ts` SHELL/CSS and the five scoped fragments at the snapshot above; contrasts recomputed with `py -3` 2026-12-13; no server, browser or screen-reader run — rendered claims are Unknown per §8.*
