# Codex reference image analysis — Part 5

Source images viewed with the read tool from `C:\Users\DELL\AppData\Local\Temp\opencode\codex-ref\app\`.
Descriptive only. Interactions are labelled **implied** where no action is shown in progress.
Text truncated by an image crop is noted as truncated; it is not reconstructed.

Window classification summary:

| # | File | Classification |
|---|---|---|
| 1 | `persistent-mode-poster.webp` | **Non-app-window** — cropped component on plain background |
| 2 | `plugins-directory.webp` | App window (macOS window on black background) |
| 3 | `product-built-engineering-review.webp` | **Non-app-window** — marketing composite panels on gradient |
| 4 | `product-chatgpt1.webp` | **Non-app-window** — cropped sidebar panel, dark theme, no window chrome |
| 5 | `product-chatgpt-sidebar.webp` | **Non-app-window** — cropped sidebar panel, light theme, no window chrome |
| 6 | `product-cloud-work-location-menu.webp` | **Non-app-window** — isolated menu card on gradient |
| 7 | `product-designed-parallel-agents.webp` | App window (macOS chrome visible; right/bottom cropped) |
| 8 | `product-ide-review.webp` | **Non-app-window** — cropped stacked components on gradient |
| 9 | `product-scale-code-review.webp` | **Non-app-window** — partial/composite PR screen, no window chrome |
| 10 | `video-poster-chatgpt-work-overview.webp` | **Non-app-window** — text-only poster/title card |

---

## 1. `persistent-mode-poster.webp`

- **Screen name:** Chat composer with model/mode selector popover ("Persistent").
- **Window flag:** **Non-app-window.** A cropped composer and one popover card on a plain off-white background. No window chrome, sidebar, or conversation area is visible.
- **Layout regions:**
  - Bottom: a wide, horizontal, pill/rounded-rectangle composer bar spanning most of the width.
  - Centre-right, overlapping the composer: a smaller white popover card anchored above the composer's mode pill.
  - Large empty off-white space above both elements.
- **Key components:**
  - Popover: lightning-bolt icon at top-left; centred purple title "Persistent"; grey subtitle "GPT-6.3 Astra >"; circular-refresh icon at top-right.
  - Popover body: a horizontal deep-violet-to-lavender gradient bar with white speckles, ending at the right in a white circle containing a purple infinity symbol, overlapping the bar's right edge.
  - Composer: placeholder text "Do anything" at top-left; "+" icon bottom-left; hand icon followed by "Ask for approval"; a light-grey pill at bottom-centre-right reading lightning icon + "GPT-6.3 Astra" in black + "Persistent" in purple + chevron-down; microphone icon; solid black circular button with a white audio-waveform glyph at the far right.
- **Visible states:** Mode popover open/expanded; "Persistent" mode selected (purple in both popover title and composer pill); composer empty (placeholder showing).
- **Colors/spacing:** White and very light grey surfaces; black primary text and black circular button; purple reserved for the mode name and gradient bar. Very large corner radii on composer and popover; generous internal padding; soft shadow under the popover only.
- **Interactions implied:** Click the mode pill to open the popover; follow "GPT-6.3 Astra >" to another model/mode list; refresh icon implies cycling/restoring a mode; "+" implies attach/add; "Ask for approval" implies an approval/permissions toggle; microphone and black waveform button imply voice dictation/input.

## 2. `plugins-directory.webp`

- **Screen name:** Plugins directory — "Make Codex work your way".
- **Window flag:** App window. A complete macOS window (red/yellow/green traffic lights at top-left) presented on a solid black background.
- **Layout regions:**
  - Title bar: traffic lights, sidebar-toggle icon, back/forward arrows, compose icon, "Plugins" (selected, pill) and "Skills" tabs at left; "Manage", "Create ⌄", and overflow "…" at right.
  - Centered content column (roughly the middle 40% of the window): heading, filter row, hero card, then stacked section lists.
  - Sections below the fold: "Featured", then "Coding" (list continues past the bottom edge of the window).
- **Key components:**
  - Heading "Make Codex work your way".
  - Filter tabs: "Curated by OpenAI" (selected pill), "Shared with you", "Created by me", "More ⌄"; "Search plugins" field with magnifier at right of the same row.
  - Hero carousel card: pastel blue/lavender abstract gradient; a white prompt chip near the bottom reading "Gmail  Draft replies for every email I'm behind on"; a black pill button overlapping the chip, "Try in chat" with an arrow icon; a vertical column of dot indicators at the card's right edge.
  - Two-column plugin lists. Each row: rounded-square brand icon, bold name, one-line grey description (truncated with ellipsis where long), and a right-aligned control — a circled "+" for not installed, or a grey checkmark for installed.
  - Featured (visible): Computer Use, Chrome, Spreadsheets (✓), Presentations (✓). Coding (visible): Hugging Face, Netlify, Vercel, Game Studio (✓), Superpowers (✓), GitHub (✓), CircleCI, Cloudflare.
- **Visible states:** "Plugins" tab selected over "Skills"; "Curated by OpenAI" filter selected; one carousel slide active (one dark dot among the right-edge dots); installed vs. not-installed distinguished by checkmark vs. "+"; window content clipped at the bottom mid-list.
- **Colors/spacing:** White window background, black headings, mid-grey secondary text, hairline section dividers. Color appears only in the pastel hero gradient and the small plugin brand icons. Narrow centered measure with wide empty margins on both sides; consistent row height and two-column rhythm.
- **Interactions implied:** Switch Plugins/Skills; open Manage or the Create menu; filter by tab or search; move carousel slides via dots; "Try in chat" inserts/runs the example prompt; "+" installs a plugin; clicking a row/name implies opening plugin detail; scrolling reveals more of the Coding list.

## 3. `product-built-engineering-review.webp`

- **Screen name:** Completed engineering task with an "Edited files" diff-summary card over its transcript.
- **Window flag:** **Non-app-window.** A marketing composite: two overlapping panels floating on a purple-blue gradient background. No window chrome or surrounding app frame.
- **Layout regions:**
  - Background panel (left, ~65% of width): a chat/task transcript.
  - Foreground card (bottom-right, overlapping the background panel): white diff-summary card.
  - Gradient backdrop filling the rest of the frame.
- **Key components:**
  - Background panel header: "Fix dashboard" title with "…" overflow at top-left.
  - User prompt bubble (pale grey, full width): "Refactor the reporting dashboard and fix the "No data" flash on load".
  - Collapsible meta row: "Worked for 1h 24m >".
  - Body paragraphs describing the refactor and the "No data" fix, and a results line beginning "All 38 dashboard tests pass, including ne…" — all partially hidden behind the foreground card and cut mid-sentence at the card edge.
  - Foreground card: file-with-plus icon in a light-grey rounded square; "Edited 16 files"; "+824" in green and "−317" in red; an outlined pill button "Review" at top-right. Below: two file rows, "app/src/pages/reports/index.tsx  +184 −76" and "app/src/api/reports.ts  +126 −43", with path prefixes in grey and filenames in black; a grey "+14 more" line.
- **Visible states:** Task completed (duration shown, outcome narrated, tests passing); diff summarized rather than shown in full; remaining files collapsed behind "+14 more".
- **Colors/spacing:** Saturated violet/periwinkle gradient backdrop; background panel in translucent pale lavender; foreground card solid white with soft shadow. Green/red used only for addition/deletion counts. Large corner radii (~24px) on both panels; comfortable padding inside the foreground card.
- **Interactions implied:** Expand "Worked for 1h 24m" for the work log; click "Review" to open the full diff; expand "+14 more" or individual file rows.

## 4. `product-chatgpt1.webp`

- **Screen name:** Sidebar navigation, dark theme (Codex workspace list).
- **Window flag:** **Non-app-window.** A cropped sidebar panel only — no window chrome. A sliver of the main pane is visible at the far right (a "9:04" timestamp, "Upd…", "canc…"), and a purple-blue gradient strip sits outside the panel at the far left.
- **Layout regions:**
  - Far-left narrow icon rail (~70px): vertical stack of icons.
  - Second column: workspace header, "New chat", "Pinned" list, "Recents" list.
  - Fading gradient at the bottom of the panel (content dissolves into the background rather than ending at a scroll edge).
- **Key components:**
  - Icon rail, top to bottom: cloud-with-terminal logo in a dark rounded square (highlighted); concentric-circle icon; clock/history icon with a blue dot badge at its upper right; folder icon; archive/box icon; hairline divider; four-shapes icon; branch/pull-request icon; grid-of-four icon.
  - Header: "Codex" wordmark with chevron-down; at right, filter/sort icon, search magnifier, panel-toggle icon.
  - "New chat" row with compose icon.
  - "Pinned" section: folder row "codex-apps"; indented items "Search experience improvements", "Refactor pull request review workflow", "Audit new permissions" (with external-link arrow and branch icons at right), "Refine merge conflict UI" (same right-side icons; this row has a lighter rounded highlight background — the selected row).
  - "Recents" section: "Account recovery changes" with a blue status dot and clock icon at right; "Manage release readiness" and "Analyze Code Review plugin usage" with a small sparkle/asterisk status icon at right.
- **Visible states:** Dark theme (near-black panel top fading to grey-violet); one pinned item selected/highlighted; blue dot on the history rail icon and on one Recents item (unread/pending implication); sparkle icons implying running/recent activity; bottom fade-out.
- **Colors/spacing:** Charcoal/black panel, white primary text, grey section labels and inactive rows. Single blue accent for status dots. Very large type relative to the crop and tall rows with generous vertical padding; clear indent hierarchy between the folder row and its children.
- **Interactions implied:** Rail icons switch destination views; "Codex ⌄" opens a workspace switcher; filter and search icons filter/open search over chats; panel icon collapses the sidebar; "New chat" starts a chat; rows open the named chat/task; external-link icon opens outside the app; branch icon implies linked pull request/branch view; the list scrolls ("Recents" continues below the fade).

## 5. `product-chatgpt-sidebar.webp`

- **Screen name:** Sidebar navigation, light theme — same layout and content as image 4.
- **Window flag:** **Non-app-window.** Cropped sidebar panel only, no window chrome; same purple-blue gradient strip at far left and same main-pane sliver at far right ("9:04", "Upd…", "canc…").
- **Layout regions:** Identical structure to image 4: narrow icon rail, header + "New chat", "Pinned" list (folder "codex-apps" with four indented items), "Recents" list, bottom fade.
- **Key components:** Identical components to image 4 — logo tile and seven rail icons in the same order, blue dot on the clock/history rail icon, "Codex ⌄" header with filter/search/panel icons, "Refine merge conflict UI" as the highlighted selected row with external-link and branch icons, "Audit new permissions" with the same icons, Recents rows with blue dot + clock icon and sparkle status icons.
- **Visible states:** Light theme version of the same state: selected row shown as a light-grey rounded highlight; blue unread dot still present on the rail icon and on "Account recovery changes"; section labels ("Pinned", "Recents") in medium grey; bottom of the list fading into pale lavender.
- **Colors/spacing:** White/off-white panel, black primary text, grey secondary text and icons, one blue accent (status dots). Selected logo tile is light grey instead of dark. Same oversized type, tall rows, and indent hierarchy as image 4; fade gradient shifts from dark grey-violet to pale lavender.
- **Interactions implied:** Same as image 4: switch views from the rail, open the workspace menu, filter/search, collapse panel, start a new chat, open pinned/recent items, follow external/branch icons, scroll the lists.

## 6. `product-cloud-work-location-menu.webp`

- **Screen name:** "Work in" execution-location picker menu.
- **Window flag:** **Non-app-window.** An isolated menu card centered on a purple-blue gradient background. No surrounding window, composer, or page is visible.
- **Layout regions:**
  - Single white rounded-rectangle card occupying the centre of the frame.
  - Inside: a small header line, then two full-width option rows.
- **Key components:**
  - Header: "Work in" in grey.
  - Row 1: cloud outline icon, "Cloud" in black, checkmark at the right edge.
  - Row 2: laptop outline icon, "This computer" in grey, no checkmark.
- **Visible states:** "Cloud" is the selected option (black text/icon + checkmark); "This computer" is unselected (grey text/icon). Single-select list with no visible radio circles.
- **Colors/spacing:** Card is white at the top shading to very pale lavender at the bottom; backdrop is a smooth violet-to-periwinkle gradient. Large corner radius (~32px), tall option rows, oversized type and icons, generous padding — a zoomed presentation of a small menu.
- **Interactions implied:** Click/tap either row to switch where work runs; checkmark moves to the chosen row; clicking outside the card presumably dismisses the menu.

## 7. `product-designed-parallel-agents.webp`

- **Screen name:** Desktop app window — open task "Refine merge conflict UI" in a three-pane Codex layout.
- **Window flag:** App window, partially cropped. macOS traffic lights and back/forward arrows are visible in the title bar; the window's right and bottom edges are cut off by the frame, on a lavender gradient background.
- **Layout regions:**
  - Title bar: traffic lights and chevrons at left; centered title "Refine merge conflict UI".
  - Left icon rail (same icons as images 4–5, at normal scale).
  - Sidebar column: "Codex ⌄" header with filter/search/panel icons, "New chat", "Pinned" list, "Recents" list.
  - Main pane (right, white, largest region): conversation for the open task.
- **Key components:**
  - Sidebar rows, including folder "codex-apps", pinned items ("Search experience improvements", "Refactor pull request review workflow", "Audit new permissions", selected "Refine merge conflict UI"), and Recents ("Account recovery changes" with blue dot + clock icon, "Manage release readiness", "Analyze Code Review plugin usage" with sparkle icons, "Notifications experience" partially visible).
  - Main pane: a right-aligned pale grey user bubble containing "can you make comment ux in the diff more simil… comments, ie drop the border, go full width, use buttons" (truncated at the right edge of the image).
  - Below it: a "9:04 AM" timestamp, then assistant text beginning "Updated in Dev: the diff composer is full width and borderless, with aligned author/… cancel/send icon buttons. I verified typing, cancel, and draft preservation; typechec…" (truncated), and "Committed as ba67351a. The update to [branch icon] PR #1539494 is blocked because the …" (truncated, fading at the bottom).
- **Visible states:** Task open and selected in the sidebar; conversation mid-stream/completed update with a commit reference and a blocked-update note; blue pending dot on one Recents item; main-pane text clipped by the image crop, not by the app.
- **Colors/spacing:** Light theme throughout: white main pane, off-white sidebar, grey text/icons, one blue status dot. Standard desktop proportions — slim rail, ~280px sidebar, flexible main pane; normal-scale type (smaller than the zoomed crops in images 4–5).
- **Interactions implied:** Back/forward title-bar navigation; switch tasks in the sidebar; open the linked PR/branch from the inline reference; scroll the conversation; the multiple pinned chats listed imply several tasks available in parallel, though no parallel-agent panel is shown in this frame.

## 8. `product-ide-review.webp`

- **Screen name:** Diff/file-change summary card above a chat composer (IDE code review).
- **Window flag:** **Non-app-window.** Two cropped components stacked and overlapping on a purple-blue gradient. No window chrome, editor, or sidebar.
- **Layout regions:**
  - Upper pale lavender-grey panel with rounded top corners: summary header plus three stacked white file rows.
  - Lower white composer card, wider than the panel above and overlapping its bottom edge.
  - Gradient backdrop around both.
- **Key components:**
  - Header row: "2 files edited  +123 −42" (additions green, deletions red) at left; "Review ↗" text button at right.
  - File rows, each a white rounded rectangle with filename in grey, green/red counts, a chevron-down at right:
    - "slider.tsx  +83 −0" followed by a blue dot.
    - "page.tsx  +40 −42".
    - "background.tsx  +15 −0".
  - Composer: large black text "Looks great, add tests."; "+" icon at bottom-left; solid black circular send button with a white up-arrow at bottom-right.
  - Note on visible content: the header totals (+123/−42 for "2 files") match only the first two rows; the third row (background.tsx, +15) is listed below them without being reflected in the header total.
- **Visible states:** Changes summarized with rows collapsed; blue dot marking one file (slider.tsx) — implied selected/active; composer containing a typed, unsent draft; send button appears active (solid black).
- **Colors/spacing:** White rows and composer on a pale lavender-grey panel over a violet gradient. Green/red reserved for diff counts; blue dot is the only other accent; black send button. Large corner radii, even gaps between file rows, rows inset from the panel edges.
- **Interactions implied:** Chevron expands a file's diff; "Review ↗" opens the full review (externally or in a new view); "+" attaches files/context; up-arrow sends the composer message to the agent.

## 9. `product-scale-code-review.webp`

- **Screen name:** Pull request detail with a "Review PR with Codex" panel.
- **Window flag:** **Non-app-window.** A partial/composite PR screen on a lavender gradient — no OS window chrome, and the right and bottom edges are cropped/faded.
- **Layout regions:**
  - Far-left narrow icon rail (home, target, clock, copies, @-mention, "…", branch icons; branch icon highlighted in a rounded tile).
  - Main PR column (left-centre): tab bar, status, title, author, Summary and Test plan sections.
  - Right column header area: "Comments" and "Reviews" lists, mostly covered by the foreground panel.
  - Foreground white panel (bottom-right, overlapping both columns): Codex review prompt with its own composer at the bottom.
- **Key components:**
  - Pill tab bar: "Summary" (selected) and "Changes +1,228 −88" (green/red counts).
  - Black "Merge" button with branch icon at top-right.
  - Green "Open" status pill with branch icon; title "Prevent duplicate checkout orders"; author avatar with "joeytrasatti" and "Aug 23".
  - Summary body: "Double-clicks and retries can create duplicate orders. Reuse the pending order before starting payment." followed by three bullets (lock order creation per shopper; reuse pending order on retry; cover classic checkout and the Checkout block).
  - "Test plan" section: "Submit checkout twice at once and retry after a timeout. Confirm one order is created and normal checkout works." Faint reaction icons (thumbs-up, smiley) and a faint "Activity" heading below.
  - Comments column: one visible row — radio circle, Codex logo, a yellow "P2" pill, and truncated text "Refresh the pending order after acq…". "Reviews" heading beneath, partly hidden behind the foreground panel.
  - Foreground panel: centred speech-bubble icon with "Review PR with Codex" beneath it; bottom composer bar with "+", placeholder "Check checkout edge cases…", microphone icon, and a grey circular up-arrow send button.
- **Visible states:** PR open; "Summary" tab active; a P2-priority Codex comment present; review panel in its initial/empty state (prompt to review, no review output yet); its composer empty with a muted (grey) send button.
- **Colors/spacing:** Pale white/lavender surfaces, black title text, grey body text. Green for "Open" and additions, red for deletions, yellow only on the "P2" pill, black Merge button. Two-column PR layout with the overlay panel taking roughly the right 40% and lower half; soft shadow on the overlay; large radii on pills, panel, and buttons.
- **Interactions implied:** Switch Summary/Changes tabs; merge the PR; open the P2 comment; type a review instruction in the Codex panel composer ("+", voice, send); scroll Comments/Reviews/Activity; react to the PR description.

## 10. `video-poster-chatgpt-work-overview.webp`

- **Screen name:** Video poster / title card — "Built to take on your most ambitious ideas".
- **Window flag:** **Non-app-window.** A text-only poster frame. No app UI, window, logo, or imagery of any kind.
- **Layout regions:**
  - Full-frame plain white background.
  - One centred text block at roughly vertical middle: two lines, centre-aligned.
- **Key components:** A single bold black sans-serif headline across two lines: "Built to take on your most" / "ambitious ideas". Nothing else is visible — no buttons, icons, branding, or borders.
- **Visible states:** Static title/poster state only. No loading, selection, or interactive state is shown.
- **Colors/spacing:** Black on white, maximum contrast, no other colors. Very large type with tight line-height; the overwhelming majority of the frame is empty white space, which is the dominant layout feature.
- **Interactions implied:** None are visible. As a video poster it implies tap/click-to-play, but no play control is rendered in the image.

---

## Build implications

- **Three-pane shell is the core pattern.** Two images show it directly (2, 7): a slim icon rail, a sidebar list, and a flexible main pane, inside a macOS window with traffic lights, back/forward arrows, and a centered title. Images 4–5 show the sidebar zoomed, in both dark and light themes with identical structure — any implementation needs theme parity for the rail, pinned/recents groups, selected-row highlight, and status dots.
- **Sidebar content model (images 4, 5, 7):** workspace switcher header ("Codex ⌄") with filter, search, and panel-toggle icons; a "New chat" action; a "Pinned" group organized by folder/project with indented child tasks; a "Recents" group. Per-item affordances visible: external-link arrow and branch/PR icon on some pinned items; a selected row with a filled highlight; a blue dot for unread/pending state; a sparkle/clock icon for running or scheduled state. The fade at the bottom of images 4–5 is a presentation effect, not a UI behavior to reproduce; image 7 shows the same list at normal scale continuing past the visible area.
- **Composer is the primary action surface (images 1, 8, 9).** Recurring elements: "+" attach at bottom-left, placeholder text, a circular send button (black with white up-arrow when active, grey when the composer is empty — image 9), and a microphone option (images 1, 9). Image 1 adds a model/mode pill inside the composer that opens a popover card (mode title, model row with ">" affordance, refresh icon, decorative gradient/infinity bar); image 8 shows a typed draft with an active send button. A build needs the empty, typed, and disabled-send states all represented.
- **The approval affordance (image 1)** — a hand icon with "Ask for approval" in the composer — is a distinct, visible control separate from the model pill; it would need its own pressed/unpressed appearance.
- **Plugins directory pattern (image 2)** is the only full catalog/marketplace screen: window title-bar tabs (Plugins/Skills), "Manage" and "Create ⌄" actions, a centered narrow column with heading, source filter tabs ("Curated by OpenAI", "Shared with you", "Created by me", "More ⌄"), a search field, a hero carousel card with dot indicators and a "Try in chat" call-to-action, then two-column category lists ("Featured", "Coding") where each row carries an icon tile, name, truncated one-line description, and a "+" install control or a checkmark for installed items. Reproducing this screen requires installed/not-installed states per row and truncation behavior for long descriptions.
- **Diff summaries are a repeated component (images 3, 8)** with a consistent visual language: "Edited N files" / "N files edited", green "+n" and red "−n" counts both in the summary and per file, file paths with grey directory prefix and black filename, a collapsed-overflow line ("+14 more", image 3), per-file chevron expanders (image 8), and a "Review" action (outlined pill in image 3, text with external-arrow in image 8). Image 8 also shows a blue dot marking one file row. Note the visible inconsistency in image 8: the header says "2 files edited +123 −42" while three file rows are listed and the third row's +15 is not in the total.
- **Task-completion presentation (images 3, 7):** user prompt in a pale bubble, a collapsible "Worked for 1h 24m >" duration row, outcome paragraphs, a test-result line, a commit reference ("Committed as ba67351a"), a linked PR reference, and a plain-language blocked-state note. Text in these marketing composites is partially obscured by overlapping cards and cropped at frame edges; that occlusion is an artifact of the composite, not a state to build.
- **PR review surface (image 9):** a pull-request page (Summary/Changes tabs with diff counts, Open status pill, title, author/date, Summary and Test plan sections, Comments with a "P2" priority pill, Reviews, Activity) with a separate Codex review panel overlaid at bottom-right containing an empty-state prompt ("Review PR with Codex"), its own composer, and a "Merge" primary action on the PR itself. Building this pattern means keeping the PR content and the agent-review panel as separate regions with the panel above the page.
- **Location picker (image 6):** a minimal single-select menu ("Work in") with icon + label rows and a trailing checkmark on the selected row ("Cloud" selected, "This computer" unselected) — no other controls. It is shown isolated on a gradient; in context it would need anchoring to whatever control opens it, which is not visible in this set.
- **Presentation vs. product:** Six of the ten images (1, 3, 6, 8, 9, 10) plus the two zoomed sidebar crops (4, 5) are not app windows — they are cropped components or marketing composites on purple-blue gradients or plain backgrounds, and image 10 is a text-only poster. Gradient backdrops, floating overlapping cards, bottom fade-outs, and truncated/obscured text in those images are presentation choices; the underlying components (composer, popover, menu, diff card, sidebar) are the reusable patterns. Only images 2 and 7 show actual window chrome and full app framing, and image 7 is still cropped at the right and bottom edges.
- **Visual system constants across the set:** white/light surfaces with black text and one restrained accent at a time (blue for status/selection dots, purple only in image 1's mode treatment, green/red exclusively for diff counts, yellow only for the "P2" pill in image 9); large corner radii on cards, pills, and composer; pill-shaped primary actions (black "Merge", black circular send, black "Try in chat"); hairline dividers instead of shadows inside app windows; generous padding and oversized type only in the zoomed crops (4, 5, 6), with normal-scale type in the full-window shots (2, 7).
