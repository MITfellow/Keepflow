# Codex reference analysis — Part 3

Source images: `changelog-mobile-support.png`, `changelog-update-prs.png`,
`cloud-browser-browser-data.webp`, `cloud-browser-website-permissions.webp`,
`dots-chromium.webp`, `dots-files.webp`, `dots-terminal.webp`,
`enterprise-analytics.png`, `gateways-before-after-header-light.webp`,
`gateways-before-after-light.webp`, `gateways-desktop-add-provider.webp`.

Descriptive only. Each entry covers screen name, layout regions, key
components, visible states, colors/spacing, and interactions implied.

---

## 1. `changelog-mobile-support.png`

- **Screen name:** Mobile task / pull-request list (Codex mobile home).
- **Layout regions:** A phone frame centered on a blue/lavender gradient
  backdrop. Inside the phone, top to bottom: iOS-style status bar, app
  header, full-width search field, a vertical list of task rows filling the
  middle, and a large primary action anchored at the bottom. The phone
  occupies roughly the central 60% of the image width; the gradient is
  visible on all sides.
- **Key components:**
  - Status bar: `9:41` left; cellular bars, Wi-Fi, and battery icons right.
  - Header: two horizontal lines (menu) icon left, centered wordmark
    `Codex`, a rounded-rectangle/archive-style icon right, separated from
    content by a hairline rule.
  - Search: light-gray rounded rectangle with a magnifier icon and
    placeholder `Search`.
  - Task rows (9 visible, last partially cut by the bottom button):
    a one-line title truncated with `…` where long, a secondary line
    `time ago · repo-name` (e.g. `Just now · monorepo`, `2m ago · website`),
    and a right-aligned trailing element — either diff counts
    (`+64 -2`, `+74 -21`, `+24 -1`, `+68 -23`) or a status pill
    (`Open`, `Merged` ×3, `Closed`).
  - Bottom button: full-width black pill, `+ New Task` in white, centered.
- **Visible states:** Mixed list states in one screen — in-progress rows
  show green/red diff counts; `Open` rows show a pale-green pill with a
  pull-request glyph; `Merged` rows show pale-purple pills; `Closed` shows
  a pale-pink/red pill. No selected row, loading, or empty state is shown.
- **Colors / spacing:** White phone surface against a soft blue-to-lavender
  gradient outside. Black primary text, medium-gray secondary text,
  green additions / red deletions. Pills are fully rounded with small
  text and tinted backgrounds. Generous vertical padding between rows
  (~2–3 lines of whitespace), consistent left alignment, large radius on
  the phone corners and on the bottom button.
- **Interactions implied:** Tap a row to open a task/PR; tap search to
  filter the list; tap the left icon for navigation/menu; tap the right
  header icon for a secondary list view; tap `+ New Task` to create a task.
  The cut-off bottom row implies the list scrolls under the fixed button.

## 2. `changelog-update-prs.png`

- **Screen name:** Desktop app, cropped header / code-diff view with an
  `Update PR` action (partial crop, not a full window).
- **Layout regions:** A white window with rounded top corners set against a
  blue gradient background. Top band: a centered black pill button and
  three icon buttons to its right. Below that, a full-width light-gray
  band with a close `×` at the right edge. Below that band, a white card
  containing a code line, with a pale-green added-line strip visible at
  the bottom edge, cropped by the image.
- **Key components:**
  - Black pill `Update PR` with a GitHub mark on the left, a vertical
    divider, and a chevron inside a dark circle on the right (split
    button).
  - Outline icons to the right: upload/share (arrow up from tray), bell,
    horizontal ellipsis `…`.
  - `×` close icon in the gray band.
  - Code card: `…` menu top-right, hairline divider, syntax-highlighted
    TypeScript: `variant?: "full" | "sidebar" | "popover" }> = ({ roomId,
    token, variant = … [""] );` — keywords/identifiers in orange, string
    literals in blue, punctuation in dark gray/red.
  - Pale mint-green horizontal strip below the code (diff addition row).
- **Visible states:** Split-button primary action in its default state;
  no menu open. The code area is scrolled/crop-limited — most lines are
  out of frame. No selection, hover, or error state visible.
- **Colors / spacing:** White and very light gray surfaces, black pill,
  medium-gray icon strokes, syntax colors (orange/blue on white),
  mint-green diff highlight. The blue gradient backdrop matches image 1.
  Flat surfaces separated by hairlines; the gray band is taller than the
  header band and empty except for the `×`.
- **Interactions implied:** Click `Update PR` to push/update a pull
  request; click its chevron segment for alternative update options;
  upload/share, notifications (bell), and overflow menu from the header
  icons; `×` dismisses the gray panel; `…` opens card-level code actions.
  The green strip implies an inline diff with additions highlighted.

## 3. `cloud-browser-browser-data.webp`

- **Screen name:** Desktop app (ChatGPT) with a centered Settings modal,
  `Cloud browser` section — default view.
- **Layout regions:** Blue gradient backdrop framing a white app window
  with rounded corners. Left sidebar (~25% width): app title/search icons
  top, navigation list, `Pinned` and `Chats` sections, user/workspace row
  at the bottom. Top-center of the main area: a `Chat | Work` segmented
  control. Center: a white rounded Settings modal overlapping the main
  area, which is dimmed/blurred behind it. A small disclaimer line sits at
  the bottom center of the main area.
- **Key components:**
  - Sidebar: `ChatGPT` title, search and panel icons; items `New chat`
    (highlighted with a light-gray background), `Library`, `Projects`,
    `Scheduled`, `Plugins`, `Agents`, `More`; `Pinned` section with
    `Health Project`; `Chats` list (`Slack Deal Scout`,
    `Daily Interest Briefing`, `Find Beach Bridge Views`, several shopping
    searches, `Show more`); bottom row with a circular avatar, `OpenAI`,
    and a small icon.
  - Settings modal, left column: `×` close at top, `Search settings`
    pill search field, then a settings nav list (`General`,
    `Notifications`, `Personalization`, `Plugins`, `Voice`, `Usage`,
    `Data controls`, `Cloud browser` — selected with light-gray fill,
    `Storage`, `Security and login`, `Account`, `Keyboard`, `Remotes`,
    `Employee Only`), each with a small outline icon; the list is cut off
    at the modal's bottom edge, implying scrolling.
  - Settings modal, right column: heading `Cloud browser` with a `ⓘ`
    info icon; a hairline divider; row `Default permissions` with
    right-aligned value `Auto approve ⌄` and helper text
    `Choose if ChatGPT asks for approval before opening websites.`;
    row `Site permissions` with helper text
    `Add sites to override the default permission.` and a pill outline
    button `Add site` at the right; section heading `Browser data`;
    row `Cookies` with helper text
    `Manage cookies saved by the cloud browser.` and a `›` chevron.
  - Blurred background behind the modal: a composer bar with
    `Medium ⌄`, a microphone icon, and a pale-green circular send button.
- **Visible states:** `Cloud browser` is the active settings section;
  `New chat` is the active sidebar item. The modal is open over a dimmed
  main window. No dropdown open; `Auto approve` is the current value.
- **Colors / spacing:** Predominantly white/very-light-gray surfaces,
  black primary text, gray helper text, hairline dividers, small outline
  icons. Blue gradient outside the window. Modal has large rounded
  corners and a soft shadow. Consistent row padding; helper text sits
  directly under each label in smaller gray type; the `Add site` button
  is a small white pill with a thin border.
- **Interactions implied:** Sidebar navigation and chat selection;
  settings search filters the left settings list; clicking a settings
  item switches the right pane; the `Auto approve ⌄` control opens a
  permission-choice menu; `Add site` adds a per-site override; the
  `Cookies ›` row drills into cookie management; `×` closes settings.

## 4. `cloud-browser-website-permissions.webp`

- **Screen name:** Same ChatGPT Settings modal, `Cloud browser` section,
  with the default-permissions dropdown open.
- **Layout regions:** Identical to image 3 (sidebar, top segmented control,
  centered modal over a dimmed window). The only change is a small white
  dropdown popover anchored to the `Auto approve ⌄` row, extending right
  and overlapping the modal's right edge and the blurred background.
- **Key components:**
  - Everything from image 3, plus the open dropdown with three options:
    - `Always ask` — helper `Ask before ChatGPT opens a website.`
    - `Auto approve` — helper `Automatically approve or deny actions based
      on their risk`, shown with a light-gray selected background and a
      `✓` checkmark at the right.
    - `Always allow` — title and helper (`Let ChatGPT open websites without
      asking.`) in orange-red, preceded by a circled/exclamation warning
      icon.
  - The modal's `Default permissions` helper text is partially covered by
    the popover (`Choose if ChatGPT asks for approval before opening we…`).
- **Visible states:** Dropdown expanded; `Auto approve` is the selected
  value; `Always allow` is visually flagged as risky via orange-red text
  and a warning icon. The rest of the screen is unchanged from image 3.
- **Colors / spacing:** Same white/gray palette; the dropdown is a white
  rounded rectangle with a soft shadow, comfortable internal padding,
  two-line entries (title + gray helper). The orange-red option is the
  only saturated color inside the modal.
- **Interactions implied:** The `Auto approve ⌄` control opens this menu;
  selecting an option sets the default website-opening permission; the
  warning treatment implies `Always allow` is a discouraged choice that
  still requires an explicit click. `Add site` and `Cookies ›` remain
  available below/behind the popover.

## 5. `dots-chromium.webp` — **not an app window: tiny icon/badge asset**

- **Screen name:** None — a single small app/tool icon (Chromium), not a
  screen.
- **Layout regions:** One small rounded-square tile filling the whole
  frame, edge to edge; no window chrome, text, or surrounding UI.
- **Key components:** A saturated blue background with a lighter circular
  glyph (browser/compass-like ring with a dot) centered in the tile.
- **Visible states:** Static icon at rest; no label, badge, or state
  marker is legible at this size.
- **Colors / spacing:** Blue gradient/disc tones with white/light-blue
  glyph; no spacing to assess — the icon is cropped tight to its bounds.
- **Interactions implied:** None within the image. As an asset it implies
  an icon used to represent the Chromium/browser tool in a list, toolbar,
  or capability picker elsewhere.

## 6. `dots-files.webp` — **not an app window: tiny icon/badge asset**

- **Screen name:** None — a single small app/tool icon (Files), not a
  screen.
- **Layout regions:** One small rounded-square tile filling the frame;
  the graphic is cropped at the frame edges, so the full icon bounds are
  not shown.
- **Key components:** A stylized folder: a darker blue tab/back shape with
  a lighter sky-blue folder front overlapping it.
- **Visible states:** Static folder icon at rest; no text or state
  indicators.
- **Colors / spacing:** Two tones of blue (deep blue behind, pale cyan
  front). No layout, padding, or typography is assessable at this size.
- **Interactions implied:** None in-image. Implies a Files tool/data-source
  icon used in menus, permission lists, or tool pickers.

## 7. `dots-terminal.webp` — **not an app window: tiny icon/badge asset**

- **Screen name:** None — a single small app/tool icon (Terminal), not a
  screen.
- **Layout regions:** One small rounded-square tile filling the frame,
  cropped tight like images 5–6; no window, text, or surrounding UI.
- **Key components:** A dark charcoal/black rounded square with a white
  prompt glyph (a `>` chevron and a small underscore/dot) toward the
  left-center of the tile.
- **Visible states:** Static terminal icon at rest; no cursor blink,
  output, or additional state is visible.
- **Colors / spacing:** Near-black background, white glyph, muted gray
  mass around it suggests the tile edge. No spacing system assessable.
- **Interactions implied:** None in-image. Implies a Terminal/CLI tool icon
  used to represent command execution capability in a list or picker.

## 8. `enterprise-analytics.png`

- **Screen name:** Analytics chart card — `Daily users by product (past 30 days)`
  (a single chart panel, not a full app window).
- **Layout regions:** One wide white card with a thin light-gray border and
  rounded corners. Title at top-left; chart area in the middle; x-axis
  labels at the bottom of the plot (`Sep 3` left, `Oct 3` right); legend
  centered below the axis.
- **Key components:**
  - Title `Daily users by product (past 30 days)` in gray.
  - Y-axis: `0` at baseline, `9` at top with a dashed horizontal reference
    line across the plot.
  - Grouped vertical bars, up to four per day: green (tallest on most days),
    steel blue, red/coral, mustard yellow (shortest, present on fewer days).
    Many days have gaps (no bars).
  - Legend: four small colored squares with labels `VS Code`, `CLI`,
    `Web`, `Code review`.
- **Visible states:** Static finished chart; no tooltips, selection, or
  hover state. The green `VS Code` series dominates; one day near the
  right reaches the `9` dashed line.
- **Colors / spacing:** White card, light-gray border, muted gray text and
  axis labels. Series colors: green, steel blue, coral red, amber. Large
  internal padding around the plot; bars are thin with uniform gaps;
  generous whitespace between the title, plot, and legend.
- **Interactions implied:** As a chart it implies hover tooltips per bar/day
  and legend toggling in a live version, but none are shown. No controls,
  filters, or date pickers are visible in the crop.

## 9. `gateways-before-after-header-light.webp`

- **Screen name:** Documentation/diagram slide — `Option A: Comparison to
  command auth` (before/after architecture diagram with header).
- **Layout regions:** White page. Header block at top (title + subtitle),
  then two stacked full-width diagram panels (`BEFORE`, then `NOW`),
  then two short explanatory lines at the bottom left.
- **Key components:**
  - Title `Option A: Comparison to command auth`; subtitle
    `The model route stays. ChatGPT identity and the gateway key take
    separate paths.`
  - `BEFORE` panel (gray hatched/diagonal-texture background, rounded
    corners): pill tag `BEFORE` + label `Command auth`. Flow left→right:
    box `Codex / Command auth` (chat-arrow icon) — line with midpoint pill
    `Gateway key` — box `Enterprise / gateway` (shield-key icon) — line —
    box `OpenAI API / API requests` (spiral logo). Caption inside panel:
    `The credential command supplies the gateway key.`
  - `NOW` panel (same hatched background): mint-green outlined pill `NOW` +
    label `Sign in with ChatGPT · Option A: launch helper`. Two parallel
    flows: red line with pink-tinted pill `Gateway key` ending at the
    `Enterprise gateway` box; blue line with light-blue pill
    `ChatGPT identity` continuing through the gateway to
    `ChatGPT / Codex backend`. Two legend rows with colored dots:
    `The same gateway key ends at the gateway` (red) and
    `ChatGPT identity reaches the Codex backend` (blue). Caption:
    `Only requests through this model provider use the gateway route.`
  - Bottom text: `Reuse the existing command and gateway key. Remove the
    old provider auth block.` / `The helper runs once per launch. When the
    key expires, obtain a fresh key and relaunch.`
- **Visible states:** Explanatory diagram only; no interactive state.
  `BEFORE` uses a neutral gray tag, `NOW` a mint-green outlined tag.
  Red vs. blue lines/dots encode the two credential paths.
- **Colors / spacing:** White page, black text, gray hatched panel
  backgrounds, white boxes with thin dark borders and small icons,
  gray midpoint pills in BEFORE, pink/red and blue tinted lines/pills in
  NOW. Wide horizontal spacing between the four boxes; lines are long,
  thin, with arrowheads at the target box. Captions sit bottom-left inside
  each panel with large empty space around the flow.
- **Interactions implied:** None — it is a static comparison graphic for
  reading, not a clickable screen.

## 10. `gateways-before-after-light.webp`

- **Screen name:** Documentation/diagram slide — `Option B: Comparison to
  environment key` (before/after architecture diagram, light/plain panels).
- **Layout regions:** Title + subtitle at top-left, then two stacked
  full-width rounded panels (`BEFORE`, then `NOW`) separated by white
  space. No bottom explanatory paragraph is visible in the crop.
- **Key components:**
  - Title `Option B: Comparison to environment key`; subtitle
    `The model route stays. ChatGPT and gateway credentials take separate
    paths.`
  - `BEFORE` panel (plain very-light surface, thin border): gray pill
    `BEFORE` + label `API-key sign-in`. Flow: `Codex / API-key sign-in`
    — midpoint pill `Gateway key` — `Enterprise / gateway` —
    `OpenAI API / API requests`. Caption: `Gateway key authenticates the
    model request.`
  - `NOW` panel: mint-green outlined pill `NOW` + label
    `Sign in with ChatGPT · Option B: native gateway OAuth`. Two flows:
    red line, pink-tinted pill `Gateway credential`, terminating at
    `Enterprise gateway`; blue line, light-blue pill `ChatGPT identity`,
    passing through to `ChatGPT / Codex backend`. Legend dots:
    `Gateway credential ends at the gateway` (red),
    `ChatGPT identity reaches the Codex backend` (blue). Caption:
    `Only requests through this model provider use the gateway route.`
- **Visible states:** Static diagram; same BEFORE (gray) / NOW (mint)
  tagging and red/blue path encoding as image 9.
- **Colors / spacing:** White/near-white panels with hairline borders
  (no diagonal hatching, unlike image 9), black text, white endpoint
  boxes, red and blue connector lines. Same box rhythm: client left,
  gateway center-right, destination far right, long connector lines.
- **Interactions implied:** None — a readable comparison graphic.

## 11. `gateways-desktop-add-provider.webp`

- **Screen name:** Desktop modal — `Add gateway or custom provider`
  (model-provider settings).
- **Layout regions:** A large centered white modal card over a blurred,
  light-gray settings page. Modal structure top→bottom: centered icon
  and title block, `Name` field, `Base URL` field, an `Authentication`
  sub-panel, a full-width toggle row, and a right-aligned footer with
  `Cancel` / `Save`. Close `×` at the modal's top-right.
- **Key components:**
  - Header: small rounded-square icon (card/gateway glyph with dots below
    it) centered above the title `Add gateway or custom provider` and
    gray subtitle `OpenAI-compatible model endpoints`.
  - `Name` label + rounded-rectangle input containing `Company gateway`.
  - `Base URL` label + input containing `https://gateway.example.com/v1`.
  - `Authentication` panel (thin border, rounded): left text
    `Authentication` + gray helper `Choose how the app authenticates
    requests to this gateway`; right-aligned dropdown
    `Environment variable ⌄`; hairline divider; label
    `API key environment variable` + input
    `COMPANY_GATEWAY_API_KEY`.
  - Toggle row (bordered, rounded): label `Set as current provider` left,
    switch right in the ON position (black track, white knob at right).
  - Footer buttons: light-gray pill `Cancel`, black pill `Save` (white
    text), bottom-right.
  - Blurred background: partial heading `Model P…`, subheading
    `Connect Ch…`, section label `Provider & G…`, a dark `Add` button at
    right, and a provider row with a spiral logo, `Open… / Built-…` text,
    a truncated `…ted` status, and an `…` menu.
- **Visible states:** Form filled with example/valid values; authentication
  type = `Environment variable`; `Set as current provider` toggle ON.
  No errors, focus ring, or validation messages visible. Background page
  is dimmed/blurred behind the modal.
- **Colors / spacing:** White modal on light gray, black primary text,
  gray subtitles/helpers, hairline borders on inputs and panels, large
  corner radius (~24px on the modal, pill-like radius on inputs/buttons).
  Generous vertical rhythm between fields; labels sit directly above
  inputs with small gaps; the authentication panel groups its related
  controls inside a bordered sub-card.
- **Interactions implied:** Type name and base URL; choose the
  authentication method from the dropdown (which swaps the field below);
  enter the env-var name; toggle `Set as current provider`; `Save`
  persists (and activates) the provider, `Cancel`/`×` dismisses. The
  background `Add` button and row `…` imply the provider list behind it.

---

## Build implications

- **Modal-over-settings pattern:** Images 3, 4, and 11 all use a centered
  white modal over a dimmed/blurred app window, with a two-column card
  (nav + detail) or a single-column form. Reuse: large corner radius,
  hairline dividers, gray helper text under every label, small outline
  icons, and a pill `×`/close affordance.
- **Permission choices need plain-language risk signaling:** Image 4 shows
  three permission modes (`Always ask` / `Auto approve` / `Always allow`)
  where the permissive option is orange-red with a warning icon, and the
  selected option carries a checkmark on a gray fill. A build should keep
  the selected-state check, per-option helper text, and color-coded
  caution for the broadest permission.
- **Per-site / per-item overrides:** `Site permissions` + `Add site`
  (image 3) and the per-provider authentication panel (image 11) show a
  default plus explicit overrides pattern, with the override control as a
  small outlined pill at the row's right edge.
- **Mobile list + fixed primary action:** Image 1 pairs a scrollable
  title/subtitle/status-or-diff row list with a full-width black pill
  CTA pinned at the bottom. Status is communicated three ways at once:
  text label, pill tint, and glyph — not color alone.
- **Split-button header action:** Image 2's black `Update PR` pill with a
  divided chevron segment implies a primary action plus a secondary
  options menu in one control; adjacent icon-only actions (share, bell,
  overflow) stay quiet gray outlines.
- **Chart card minimalism:** Image 8 is a single bordered white card:
  left-aligned gray title, sparse axis labels, a dashed reference line,
  thin grouped bars, and a centered legend with color squares. No grid
  clutter; empty days are left blank rather than zero-height artifacts
  being labeled.
- **Before/after diagrams as a documentation component:** Images 9–10
  use identical box-and-line flows with `BEFORE` (gray) / `NOW` (mint)
  tags, red = credential that terminates at the gateway, blue = identity
  that passes through, midpoint pills labeling each hop, and a caption
  line pinned inside each panel. The only difference between the two is
  panel texture (hatched vs. plain), so the component is one diagram with
  a surface variant.
- **Tool icons are standalone assets:** Images 5–7 (`dots-chromium`,
  `dots-files`, `dots-terminal`) are cropped rounded-square glyphs, not
  screens. A build should treat them as a small icon set (browser, files,
  terminal) for capability/tool lists, and not infer any layout from them.
- **Cropped reference images:** Images 2 and 8 are partial crops (header
  band + one code card; one chart card). Layout conclusions are limited
  to the visible region; full-window structure cannot be derived from
  these two files.
- **Shared visual language across all app screens:** white surfaces,
  black primary buttons/text, light-gray secondary surfaces and helper
  text, hairline borders, fully-rounded pills for small actions, outline
  icons, and large radii on cards/modals. Saturated color is reserved for
  meaning: status pills, diff counts, chart series, red/blue credential
  paths, and the orange-red permission warning.
