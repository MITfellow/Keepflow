# Codex Home spec — single-page build target (AgentStore Desktop shell)

- **Status:** spec only. No code in this document. The builder converges the
  Local Core shell (`services/local-core/src/ui.ts` + `ui-fragments/home-*.ts`)
  to this file for the **Home / Chat page only**. Other tabs (Threads, Agents,
  Tasks, Settings) are out of scope except where they share the shell.
- **Reference images (Observed, viewed 2026-12-13):**
  `app-codex-app-basic-dark.webp` and `app-codex-app-basic-light.webp`
  (macOS-style app window, new-chat empty state, 3600×2026) from
  `C:\Users\DELL\AppData\Local\Temp\opencode\codex-ref\app\`, plus
  `windows-codex-windows-dark.webp` (complete Windows app window, active
  completed thread, 1919×1152) for transcript continuity. Analysis basis:
  `docs/design/codex-analysis/part-1.md` §§3–4 and
  `docs/design/codex-analysis/part-6.md` §8; tokens reconciled with
  `docs/design/desktop-ui-spec.md` §§1–2.
- **Labels:** **Observed** = seen in a reference image or read in our code
  today. **Inferred** = follows from Observed evidence (scale conversions,
  equivalences). **Unknown** = not established; stated, never papered over.
- **One-sentence principle:** calm, precise, trustworthy — the empty home and
  every later thread state show where the agent runs, what it may touch, and
  what it just did, in that order.

## 0. Measurement method and uncertainty (read before trusting any number)

All pixel/colour values below were measured from the image files with a
Python/PIL script (`getpixel` point samples, column/row edge scans, and
most-common-colour counts over regions — core glyph/fill colours, not
anti-aliased edges).

- **Scale (Inferred, strong):** the basic mac captures are treated as **2×**
  (window 2666 image px ≈ 1333 CSS px) and the Windows capture as **1×**
  (window 1382 px ≈ 1382 CSS px). Triangulation: sidebar glyph cap-height
  is 19 image px in basic and ~10 px in Windows (both ⇒ ~13 px font at
  2×/1× respectively), and composer height measures 192 image px basic /
  96 px Windows (both ⇒ 96 CSS px). Residual scale uncertainty ≈ ±5%.
- **Colour uncertainty:** WebP compression and anti-aliasing ⇒ ±2–4 per
  channel on solid fills. The **sidebar is the exception**: in the basic
  captures it is translucent over the blue/purple desktop wallpaper, so
  sampled values drift with position (dark: `#222944`→`#3b3d44` top-to-
  bottom; light: `#dae2f7`→`#eff3f7`). Sidebar hexes below are therefore
  opaque *equivalents*, uncertainty ±8 per channel (Inferred).
- **Platform discrepancy (Observed):** dark main surface samples `#111111`
  (basic) vs `#181818` (Windows); dark composer `#262626` (basic) vs
  `#1c1c1c` (Windows). Home is specced from the basic captures; the Windows
  values are recorded as a variant, not averaged away.
- Marketing backdrops, window drop shadows and the abstract wallpaper are
  presentation artwork (part-1 build implications) — never specced as UI.

## 1. Layout regions and pixel targets

### 1.1 Regions (Observed in basic dark/light; identical layout, swapped tokens)

```text
┌ Sidebar 280 ─────────────┬ Main pane ─────────────────────────────────┐
│ [brand / window strip]   │ Main header 40: title left · pills right   │
│ New chat · Threads…      │                                            │
│ ── Chats ──   (rows 31px)│        "What should we build in <proj>?"   │
│ ── Projects ──           │        ┌─ Composer card 736×96, r20 ─────┐ │
│ ── (saved threads) ──    │        │ placeholder · controls · send   │ │
│                          │        └─ context strip 40 (optional) ───┘ │
│ sidebar status (quiet)   │        suggestion rows (home only)         │
│ Settings                 │   [active thread: transcript column here,  │
└──────────────────────────┘    composer pinned at column bottom]       │
```

- **Empty home (Observed):** header row, then a centred stack — hero
  heading, composer card, context strip, three suggestion rows — centred
  slightly above middle (heading centre ≈38% of main-pane height in basic,
  Inferred from glyph bbox y788–829 image px in a 1757 px-tall window).
  The composer is **not** bottom-pinned in this state.
- **Active thread (Observed, Windows §8/9):** same sidebar and header;
  transcript column scrolls in the same 736 px column; composer pinned at
  the column bottom; "Worked for …" divider, outcome prose and a
  change-summary card sit between transcript and composer. Transcript
  continuity rule: typing the first message transitions empty→active
  without the composer jumping horizontally (same column, same width).

### 1.2 Pixel targets (1280 px viewport unless stated)

| Region / element | Target | Measured basis | Tolerance |
|---|---|---|---|
| Sidebar width | **280 px** | 307 CSS basic (614 img px ÷2), 297 px Windows (258→~555) | 260–310 px; 20–24% of window |
| Sidebar row height | **31 px** | pitch 61–62 img px basic = 30.5 CSS; ~30–31 px Windows | 30–32 px |
| Sidebar inline padding | **18 px** (icon start) | basic icon x500 − left 464 = 36 img px = 18 CSS; Windows 276−258 = 18 px | 16–20 px |
| Sidebar text inset | ~41 px (icon 16 + gap) | basic text x546 (41 CSS); Windows text ~300 (42 px) | ±3 px |
| Main header height | **40 px** | title glyphs centred ~22 CSS below window top; pill h 26 CSS (y154–206 img) | 40–44 px |
| Header pill height / text | 28–32 px / 13 px | pill 26 CSS measured; existing fragment uses 32 px | pass 26–32 px |
| Header horizontal padding | **16–20 px** | basic title x1112 − boundary 1078 = 17 CSS; Windows ~24 px | 16–24 px |
| Content column max-width | **736 px** (46 rem) | composer 728 CSS basic (1376→2832 img), 742 px Windows (728→1470); desktop-ui-spec §1.3 already sets 46 rem | 720–750 px |
| Composer width | = column (736 max, centred) | as above; basic margins ≈149 CSS/side in a 1026 CSS main pane | `min(736, main−32)` |
| Composer height (1-line) | **96 px** | 192 img px basic ÷2 = 96; 96 px Windows | 92–100 px |
| Composer radius | **20 px** | corner fit: left edge reaches full inset ~40 img px below top ⇒ R≈20 CSS (16–24 plausible) | 18–22 px |
| Composer padding | **14 px inline/top, 10 px bottom** | placeholder text inset 27 img px = 13.5 CSS basic; 12 px Windows; matches `home-composer-shell` (14/14/10) | ±2 px |
| Context strip under composer | 40 px, attached under card | y1082–1168 img = 43 CSS basic | 38–44 px; omit rather than fake (§5) |
| Suggestion rows | ~40 px rows, hairline dividers | text runs pitch 82–84 img px = 41–42 CSS basic | 38–44 px |
| Hero heading | **24 px**, 600, centred | glyph bbox 962×42 img px ⇒ ~24 px font (481 CSS wide, 21 CSS ascender-to-baseline) | 22–25 px |

**Known conflicts the builder must resolve (Observed in our code):**
`ui.ts:516` sets `.chat-main` max-width **840 px** and `ui.ts:341` sets the
sidebar grid track to **260 px**. Both deviate from the targets above
(736 / 280). The home column check (§6) cannot pass until `ui.ts` changes;
`home-transcript-column.ts` itself notes the 840 px measure is owned by
`ui.ts`. Sidebar 280 also matches desktop-ui-spec §2.1.

### 1.3 Type sizes (snapped: 13 / 14 / 15 + hero exception)

| Role | Size | Use | Measured basis |
|---|---|---|---|
| Sidebar / meta | **13 px** | primary nav, thread/project rows, timestamps, section labels, suggestion text, composer controls, context strip | cap-height 19 img px @2× / 10 px @1× ⇒ 13 px |
| Body | **14 px** / lh 1.5 | transcript prose, composer textarea + placeholder, tool lines (mono 13–14) | Windows assistant lines pitch 21 px ⇒ 14/1.5; placeholder caret 17 px @1× |
| Thread title | **15 px**, 600 | active-thread header title; token-panel `h2` | Windows title glyphs 13 px bold ⇒ ~15 px; `home-token-panel` already 15 px |
| Hero prompt | **24 px**, 600, lh 1.2 | empty-home heading only | §1.2; `home-hero` already 1.5 rem = 24 px |

Home header title ("New chat") sits between roles: 14 px/600 is the target
(basic glyphs ~13 px; Windows thread title ~15 px bold) — either passes §6.

### 1.4 Viewport bands

Governing bands are desktop-ui-spec §2 (≥1100 full; 900–1099 compact;
≤899 browser single-column; ≤560 small-phone trim), restated by
`home-responsive.ts` at its existing 860/560 px breakpoints — harmonise to
one set in the build rather than stacking both.

| Band | Sidebar | Column | Composer |
|---|---|---|---|
| ≥1100 (incl. 1280 check) | 280 px fixed | 736 max centred | one row of controls |
| 900–1099 (900 check) | icon rail 68 px (labels visually hidden, kept for AT) **or** 260 px per `ui.ts` — pick one, record it | full main width, max 736 | control row wraps; targets stay ≥32 px desktop dense, ≥44 px if touch |
| ≤899 (375 check) | drawer overlay via ☰ (44 px), Esc/scrim close, focus returns | full width − 32 px gutters | padding 10 px, pickers wrap to ≤2 lines, Send reachable thumb-side; hero 20 px (≤560: 18 px) |

No horizontal scroll at 375/900/1280 in any state (desktop-ui-spec §6).

## 2. Tokens — light and dark

Measured core colours are **Observed**; the shipped value is the token the
builder sets. Where the measured value fails our AA floor, the shipped
value is deliberately darker/lighter and the divergence is recorded (§5) —
fidelity never overrides contrast (desktop-ui-spec §1.5 measured pairings
remain the gate for any new hex).

### 2.1 Light (basic light + Windows light; solid fills)

| Token | Measured (Observed) | Ship target | Note |
|---|---|---|---|
| `--paper` (main bg) | `#ffffff` | `#ffffff` | exact sample, both captures |
| `--sidebar` | basic translucent gradient `#dae2f7`–`#eff3f7`; Windows solid `#f3f3f3` | `#f5f5f7` | opaque equivalent; blue tint is backdrop bleed (Inferred). `home-light-palette` already `#f5f5f7` |
| `--sidebar-active` | Windows selected row `#e8e8e8` | `#e8e8ec` | fragment value within ±4; never colour alone (also `aria-current`) |
| `--inset` / context strip | `#f5f5f5` | `#f5f5f7` | strip sample `#f5f5f5` core |
| `--composer` | `#ffffff`, border core `#e2e2e2` | paper + `--border` `#dcdce0` | border is decorative hairline; controls carry `--border-strong` |
| `--ink` | text core `#0d0d0d` | `#1d1d1f` | existing token, AA 16.83 on paper (desktop §1.5); Δ negligible visually |
| `--muted` (secondary text) | control/suggestion core `#888888` | `#515154` | **AA adaptation:** `#888888` = 3.54:1 on white, fails normal text. Codex placeholder core is even fainter (`#c3c3c3`, 1.7:1) — do not copy; shipped placeholder = `--muted` per desktop §1.5 |
| `--accent` (links/file links) | not core-sampled in this pass (Unknown exact) | `#0066cc` | existing token, AA 5.57; Windows outcome links are blue (Observed, part-6 §8) |
| `--diff-add` / `--diff-del` | `#48a04d` / `#ce4035` | both, both themes | core-sampled in basic header (+1,368 / −13); always paired with `+`/`−` glyphs and numbers, never colour alone |
| `--success` (awaiting/approved pill) | fill core `#c1e2d0` (Windows light) | tint + `--success-ink #146c2e` | desktop §1.1 proposed pair, AA-verified there |
| Send disabled fill | `#878787` circle | `--disabled` treatment | measured circle; ready state = ink fill, paper arrow (part-6 §8) |
| Header pill | white fill, border `#ececec` | paper + `--border` | height §1.2 |

### 2.2 Dark (basic dark primary; Windows dark as variant)

| Token | Measured (Observed) | Ship target | Note |
|---|---|---|---|
| `--paper` (main bg) | `#111111` basic; `#181818` Windows | `#101012`–`#111111` | pick one; `home-dark-palette` uses `#101012`. Record the choice; Δ≤1 |
| `--sidebar` | basic translucent `#222944`–`#3b3d44`; Windows `#1d1f31`/`#1e1f28` | `#23232e` | opaque equivalent (Inferred, ±8/ch); fragment value kept |
| `--sidebar-active` | Windows selected row `#262a3d` | `#33333f` | fragment value is lighter than sample; either passes if paired with `aria-current` + text |
| `--inset` / context strip | strip `#181818` | `#1d1d21` | fragment `--inset`; strip may equal `--inset` |
| `--composer` | `#262626` basic; `#1c1c1c` Windows | `#262626` | harmonise `home-composer-shell` `#26262c` → `#262626` (Δ trivial, one token only) |
| `--ink` | core `#fcfcfc`–`#ffffff` | `#f5f5f7` | fragment value |
| `--muted` | control core `#919191`; placeholder core `#5c5c5c` | `#a1a1a6` | **AA adaptation:** shipped muted = 7.39:1 on `#101012`, 6.04:1 on sidebar (computed in `home-dark-palette` header). Measured placeholder `#5c5c5c` on `#262626` ≈2.9:1 — do not ship |
| `--accent` | Unknown exact (not sampled) | `#6cb2f5` | fragment dark accent; verify ≥3:1 non-text + ≥4.5:1 as link text on `#111111` at build |
| `--diff-add` / `--diff-del` | green core `#48a04d` (basic dark header) | `#48a04d` / `#ce4035` | parity with light (part-6 §8: semantic colours constant across themes) |
| `--success` pill | fill core `#25413a` (Windows dark) | dark tint + light success-ink, AA-check at build | word "Awaiting approval" always present |
| Send disabled fill | `#919191` circle | `--disabled` treatment | ready = paper fill, dark arrow |
| Header pill | fill `#181818`, border `#2b2b2b` | `--inset` fill + `--border` | subtle by design in dark (part-6 §9) |

**Theme mechanism (Observed):** `home-light-palette.ts` /
`home-dark-palette.ts` define `:root:not([data-theme="dark"])` and
`:root[data-theme="dark"]` token blocks, spliced **last**
(`home-dark-palette.ts:9-17`, incl. the settings-subtree specificity
caveat). Desktop-ui-spec §1.1 still says dark is "light only / Unknown" —
that text is stale against these fragments; this spec supersedes it for
Home. Coordinator: update desktop-ui-spec §1.1 at the gate.

## 3. Component inventory with fragment mapping

Every component lists its single owning file. "Owner" = the file the
builder edits; `ui.ts` owns shell markup/ids (Verified: it exports
`SHELL_HTML`/`APP_CSS`/`APP_JS` string constants and imports the fragments).

| # | Component (reference → ours) | Owner file | Contract / notes |
|---|---|---|---|
| 1 | App frame, tokens, layout grid | `services/local-core/src/ui.ts` | 260→280 px sidebar track, 840→736 px column (§1.2 conflicts) |
| 2 | Dark palette | `ui-fragments/home-dark-palette.ts` | splice LAST; settings subtree caveat in its header |
| 3 | Light palette | `ui-fragments/home-light-palette.ts` | splice after dark; mutually exclusive guards |
| 4 | Sidebar brand row | `ui-fragments/home-sidebar-brand.ts` | `.sidebar-brand` exists in `ui.ts` markup; css-only |
| 5 | Sidebar primary nav (New chat/Search/Plugins/Automations → our tabs) | `ui-fragments/home-sidebar-nav.ts` | restyles `.tab-bar` (Chat/Threads/Agents/Tasks/Settings) into the sidebar column; no fake rows (§5) |
| 6 | Thread/project sidebar lists + resume | `ui-fragments/sidebar-threads.ts` | `dx-resume-session` event; `textContent` rows only |
| 7 | Sidebar search/filter | `ui-fragments/threads-search.ts` | owns flat-list filtering; must not fight #6 |
| 8 | Sidebar bottom status (Settings row → status + Settings) | `ui-fragments/home-sidebar-status.ts` | quiet muted text; state carried by words, never colour alone. Note its 11.5 px is denser than the 13 px target — acceptable only for this status line |
| 9 | Sidebar labels wiring ("Open chats"→"Chats", "Threads"→"Projects") | `ui-fragments/home-wiring.ts` | js LAST; `dx-home-action` listener lives here |
| 10 | Main thread header (title, pickers, chips, Changes toggle) | `ui-fragments/home-thread-header.ts` + `ui-fragments/header-pickers.ts` | header min-h 40, pills 32 px in fragment (pass range §1.2); 148 px Windows caption clearance stays `ui.ts`-owned |
| 11 | Home hero heading (empty state only) | `ui-fragments/home-hero.ts` | shows only while `#chat-transcript-empty` exists; `dxSetHomePrompt(text)` via `textContent`, ≤120 chars; default "What should we work on?" |
| 12 | Transcript column sizing on Home | `ui-fragments/home-transcript-column.ts` | empty-state flex growth; column max-width itself stays `ui.ts` |
| 13 | Transcript rendering (user/assistant/system/tool/result, "Worked for", Latest pill) | `ui-fragments/transcript.ts` | `dxAppendMessage(kind,…)`; scroll-hold + Latest pill; 1000-event/10k-char caps → dropped-output note |
| 14 | Approvals host spacing on Home | `ui-fragments/home-approvals-host.ts` | CSS-only; empty host collapses (no phantom gap) |
| 15 | Approval card (the trust component) | `ui-fragments/approvals.ts` | `dxRenderApproval(el, approval, {onDecision})`; deny-focused (§4) |
| 16 | Composer card + attach/mentions/counter | `ui-fragments/composer.ts` | owns `#chat-attach*` read path; mention items via `window.dxMentionItems` from local agents; 36 px circles, 32 px pills (dense-desktop tradeoff, focus rings kept) |
| 17 | Composer card shell (radius/padding/surface) | `ui-fragments/home-composer-shell.ts` | radius 20, padding 14/14/10 (matches §1.2); dark surface → `#262626` (§2.2) |
| 18 | Suggestion rows (home only) | `ui-fragments/home-suggestions.ts` | real actions only: resume-latest / open-threads / open-settings; coordinator must delete the static duplicate block in `ui.ts` (fragment header lists ids/lines) or rows double-render |
| 19 | Context strip equivalents (project / Local / branch) | `ui.ts` `.chat-controls` + #10 pickers | see §5: project→agent picker, Local→device label, branch→omitted |
| 20 | Change/diff summary (right-panel Changes; transcript result card) | `ui-fragments/diffs.ts` (+ `transcript.ts` result kind) | `dxRenderChanges`; Undo dispatches `dx-undo-request`, mutates nothing itself |
| 21 | Core-token panel (unauthenticated browser) | markup `ui.ts` `#core-token-panel` + `ui-fragments/home-token-panel.ts` | fragment is scoped restyle only (r12, pad 16, h2 15 px, body 13 px) |
| 22 | Shared empty/error presets | `ui-fragments/empty-states.ts` | `dxShowEmptyState(el, opts)`; `textContent` titles/bodies |
| 23 | Focus-visible restatement | `ui-fragments/home-focus-visible.ts` | 3 px accent outline, offset 2, on sidebar/composer/header controls |
| 24 | Reduced motion | `ui-fragments/home-reduced-motion.ts` | kills transitions + smooth scroll under `prefers-reduced-motion` |
| 25 | Responsive overrides | `ui-fragments/home-responsive.ts` | 860/560 breakpoints; reconcile with §1.4 bands |
| 26 | Keyboard (Ctrl+Shift+O new chat, Ctrl+L composer, history) | `ui-fragments/keyboard.ts` | reads `window.dxComposerHistory` from #16 |

Invariants carried into every component (Observed contracts):
all agent/catalog text via `textContent`, never `innerHTML` (`ui.ts` header
contract; desktop-ui-spec §0); colour never sole carrier of meaning;
focus never moved by streaming updates.

## 4. States

### 4.1 Empty home (default screenshot state)
Hero heading (project-specific via `dxSetHomePrompt`, else default) +
composer (placeholder only, **send disabled** — grey circle `--disabled`
fill, `aria-disabled`/disabled semantics per desktop §3.8) + agent/mode
pickers + attach (disabled with reason text if unavailable, desktop §3.4) +
context strip (only if real equivalents exist, §5) + suggestion rows.
Sidebar shows "No chats" empty text when no chats exist (Observed in
basic captures). Back/forward chevrons dimmed/disabled where history is
empty. No messages, no skeleton, no phantom approvals gap (#14 collapses).

### 4.2 Active thread
Hero hidden once `#chat-transcript-empty` is gone; header title = thread
title (15 px) + quiet project/agent line. Transcript per #13: muted tool
lines, full-width assistant prose, centred "Worked for …" hairline
divider, result/change card (#20) with Undo where journal data is real.
Composer pinned at column bottom, placeholder switches to follow-up copy
(reference: "Ask for follow-up changes" — ours must not say Codex; use the
shell's existing follow-up placeholder). While running: Send disabled
with reason "Agent is working — Stop to send a new message" (busy is
server truth, desktop §3.4; **no queue/steer chip**), Stop enabled.
Streaming appends without moving focus or yanking scroll (Latest pill).

### 4.3 Approval prompt (within active thread)
Card per #15/desktop §3.3: pending = warn tint + exact detail in mono +
scope line in ADR-0021 plain words; initial focus = "Don't allow";
Enter/Esc = deny only while parked. Submitting = all buttons disabled.
Resolved = one-line outcome (allowed = success chip + words; denied =
muted + danger-ink words), removed from tab order. `unknown_scope` →
inline error, valid buttons re-enabled; card never silently vanishes.

### 4.4 Token prompt (unauthenticated browser state)
`#core-token-panel` visible (markup/behaviour in `ui.ts`, restyle #21):
heading 15 px, body 13 px muted, token input (never echoed back), action
button. Home layout around it stays intact; the panel must not push the
composer off-screen at 375 px — it scrolls with the page or overlays per
`ui.ts` ownership (position is Unknown in this pass; builder verifies by
screenshot, §6). Token text is never rendered, logged, or persisted by UI.

### 4.5 Unpaired (paired-token absent, browser or desktop)
Catalog-dependent surfaces say so in words: sidebar status "Core: not
paired" (#8), agents note "Not paired yet. Pair this machine from a
terminal (see Settings)…" (`ui.ts` strings, Observed), Agents tab shows
the not-paired panel instead of a catalog list. Local threads/chats keep
working (threads are device-local, `ui.ts` refresh comment); cloud
unreachable ≠ local chat blocked — banner only (desktop §4.1). No fake
"paired" success anywhere.

### 4.6 Dark / light
Same DOM, token swap only (`data-theme`, #2/#3 spliced last). Semantic
colours (diff green/red, success/danger words) stay constant; surfaces,
text, borders, pill fills swap together (Observed parity, part-6 §8–9).
Composer elevation step (main → composer surface) holds in both themes.
OS-dark with no explicit theme follows the existing `ui.ts` mechanism
(Unknown in this pass — builder states it, does not invent a toggle).

### 4.7 Mobile (375 px, and 900 px compact)
Sidebar hidden behind ☰ drawer (≤899) with scrim/Esc/focus-return;
header wraps (`home-responsive`); hero 20→18 px; composer padding 10 px;
picker row wraps (≤2 lines), Send stays ≥44 px touch target at 375
(desktop §2.3) even though desktop density is 32–36 px; approval buttons
stack full-width in visual = tab order with initial focus on Deny.
No horizontal scroll; long thread titles truncate with ellipsis +
`aria-label` carrying the full text (desktop §2.2 rail rule applied to
drawer rows too).

## 5. Honest divergences (reference → ours; never fake the reference)

| Reference element | Why we cannot copy it | Our equivalent / decision |
|---|---|---|
| **Plugins** sidebar row (basic) / **Skills** (Windows) | No plugin directory or skill backend is wired to Home | Omit the row. Agents live in the Agents tab (#5 nav; `agents-view` fragment is not a Home component). A dead or decorative row is forbidden |
| **Automations** (basic sidebar; Windows nav) | No scheduler backend in the Local Core home surface | Omit. Nearest honest surface is the Tasks tab (one-shot tasks via `tasks-activity`), labelled "Tasks", never "Automations" |
| **Commit** pill + diffstat "+1,368 −13" (basic header); Open/Hand off pills (Windows) | No git-commit, editor-open, or hand-off operation is wired in the header; a pill that does nothing is a fake affordance | Header right = real shell actions only: Changes toggle (#20), Stop/Undo/Close per `home-thread-header` comment. Diffstat chip (`header-pickers`) renders **only** with real journal counts, else omitted. Undo (journal) ≠ Commit — never labelled Commit |
| **Model picker** ("GPT-5.4", "GPT-5.3-Codex") + **effort** ("Extra High"/"Medium") | No model-selection backend; inventing model names would be a false claim | Agent picker (local projects from `/v1/local-agents`) + Mode picker (5 modes, ADR-0021 glosses, desktop §3.7). The header model/effort select is a *mode-preset alias* (`dx-mode-change` detail: mode + effort fast/balanced/deep) and must be labelled as a preset, not a model. Fragment header already states it makes no backend claim — keep that honesty in UI copy |
| **Permissions dropdown** ("Default permissions") | Ours is a mode taxonomy, not a permission editor | Mode picker with one-line gloss in the hint row (desktop §3.4/§3.7). Granular permission moments happen on the approval card (§4.3), whose scope strings are ADR-0021 verbatim. The cloud-permissions modal (part-6 §10) has no Home equivalent — do not build it here |
| **Mic / voice** button | No voice backend | Omit, or disabled with visible reason (desktop §3.4 attach pattern). Never a live-looking mic |
| **Attach "+" / "@ plugins or files" / "/" commands / "$" skills** placeholder | Partially real: file attach exists (#16, 65,536-byte budget, 10,000-char server cap); plugins/skills mentions do not | Placeholder must only promise what ships. Mentions = local-agent/file items supplied via `dxMentionItems`; no plugin/skill tokens. Attach disabled ⇒ reason text, not a silent no-op |
| **Project / "Work locally" / branch strip** under composer | "Work locally" and branch have no backend in this shell | Project → agent picker (local project path). Locality → where-it-runs label in header ("On this device", desktop §3.7). Branch → omitted entirely |
| **Traffic lights, window chrome, translucent sidebar over wallpaper** | Chrome is OS/Electron-owned; browser/Electron-full-bleed windows have no desktop backdrop to bleed through | No fake traffic lights in HTML. Sidebar uses opaque token (§2). Windows caption clearance (148 px) already handled in `ui.ts`/`home-thread-header` |
| **Faint placeholder/secondary text** (`#c3c3c3` light, `#5c5c5c` dark measured) | Fails AA (1.7:1 / ~2.9:1) | Ship `--muted` (§2 adaptations); screenshot diff vs reference is expected and correct |
| **30 px sidebar rows / 32 px pills** | Below the 44 px touch floor | Pointer-desktop density is the reference look; at ≤899/375 targets grow to ≥44 px (§4.7). Do not shrink text to buy target size |
| **Truncated one-line tool records** ("Ran $i=1; …" cut at pane edge, Windows) | Our lines must wrap (200% zoom, narrow widths) | Tool lines wrap with `overflow-wrap:anywhere`, collapse after 12 lines (#13). Visual rhythm (muted, dense) matches; truncation does not |
| **Assistant character / yellow bubbles / task pills** (part-6 §4 poster composite) | Marketing composite, not app UI (part-1 flag) | Not a source for Home. Ignore |

## 6. Acceptance checklist (screenshot-based; coordinator gate)

Capture with Playwright (or Electron shell) at **1280×820, 900×600,
375×667**, in **light and dark**, for **home-empty** and **thread-active**:
12 core shots. Plus token-prompt and unpaired at 1280 (light+dark = 4
extra). Name files `<w>x<h>-<theme>-<state>.png`. This spec author captured
none — any claim of visual pass without these files is **Unknown**.

Per shot, all must hold:

- [ ] No horizontal overflow; exactly one `h1`; every control labelled;
      focus ring (§3 #23) visible on Tab walk
- [ ] Sidebar 280±16 px (≥1100), rows 13 px/31 px pitch; selected row =
      tint + `aria-current`, not colour alone
- [ ] Column: composer bounding-box width 720–750 px at 1280 (736 target),
      centred; transcript left edge aligns with composer left edge
- [ ] Composer: radius 20±2 px, padding 14/14/10±2, height 96±4 px
      single-line; send = disabled grey circle when empty/running,
      ink/paper when ready; placeholder readable (AA), not the measured
      faint reference grey
- [ ] Home-empty: hero 24±1 px centred, stack centred ≈38% height,
      suggestions visible, approvals host leaves **no** gap, sidebar
      "No chats" when empty
- [ ] Thread-active: composer pinned bottom of same column; tool lines
      muted/wrapped; "Worked for …" divider; result card + Undo only with
      real journal data; streaming does not move focus/scroll
- [ ] Approval pending shot: focus lands on "Don't allow"; resolved shot:
      one-line outcome, buttons out of tab order
- [ ] Token-prompt shot: panel visible, token never echoed, composer
      reachable at 375 by scroll/focus
- [ ] Unpaired shot: "not paired" words in sidebar status + Agents area;
      local chat still usable; no fake success
- [ ] Dark/light pairs: pixel-diff = surfaces/text/borders only; diff
      green/red and success/danger words unchanged; composer elevation
      step visible in both
- [ ] 900 px: rail/drawer behaviour matches recorded §1.4 choice; header
      wraps without clipping pills
- [ ] 375 px: drawer opens/closes (Esc, scrim, focus return), pickers
      ≥44 px targets, approval buttons stacked, hero ≤20 px, no clipped
      Send; 200% text zoom re-check at 1280 with no horizontal scroll
- [ ] Reduced-motion emulation: no transitions/smooth-scroll (#24)
- [ ] Keyboard: Ctrl+Shift+O → new chat + composer focus; Ctrl+L →
      composer focus; Enter sends, Shift+Enter newline; Esc closes
      drawer/panel and returns focus (#26)
- [ ] Contrast: re-run desktop-ui-spec §1.5 computation for every hex in
      §2 as shipped; no unmeasured pairing ships. `textContent` spot-check
      with a `<script>`-titled fixture thread (must render inert)

**Token-prompt interpretation note (Inferred):** §4.4 reads "token prompt"
as the `#core-token-panel` unauthenticated-browser prompt (the only token
prompt in our shell). Approval prompts are covered in §4.3 either way.
