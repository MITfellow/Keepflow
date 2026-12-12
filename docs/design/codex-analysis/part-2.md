# Codex reference analysis — Part 2

Read-only visual analysis of 11 images in `C:\Users\DELL\AppData\Local\Temp\opencode\codex-ref\app\`.
Each entry covers: screen name, layout regions, key components, visible states, colours/spacing, and interactions implied.
Images are flagged as **[APP WINDOW]**, **[CROPPED APP UI]** (real UI, but no complete window chrome), or **[NON-APP-WINDOW]** (marketing/poster/chart imagery with no usable app chrome).
Description only — no assets, logos, copy, or imagery are to be copied.

---

## 1. `article-desktop-picker-work.webp`

- **Screen name:** Desktop app — sidebar workspace/mode picker, popover open.
- **Type:** **[CROPPED APP UI]** — left portion of a macOS app window over a starfield photograph. Right/main pane is blank white and cut off. Not a complete window shot.
- **Layout regions:**
  - Top-left: macOS traffic-light window controls (red, amber, green circles).
  - Sidebar (left ~55% of frame): picker trigger at top, opened popover card below it, then two nav rows.
  - Right edge: narrow sliver of the main content pane, empty.
  - Background outside the window: dark starfield/space photo.
- **Key components:**
  - Pill-shaped picker trigger labelled "ChatGPT **Work**" (second word in blue) with a chevron-down.
  - Floating popover card with very large corner radius containing two selectable rows:
    - "Work" in blue, subtitle "For getting work done" in grey, check mark at right, light-grey selected-row background.
    - "Codex" in purple, subtitle "For developers" in grey, no check.
  - Sidebar nav rows with line icons: clock + "Scheduled", four-square grid + "Sites".
- **Visible states:** Popover open; "Work" is the selected/active mode; "Codex" unselected.
- **Colours / spacing:** Near-white sidebar, white popover with soft shadow, black primary text, grey subtitles, blue accent for the selected mode and purple for the alternative. Large radii (popover noticeably rounder than the window corners). Generous vertical spacing; nav rows are tall touch targets. Title text in the trigger is large (~30px relative).
- **Interactions implied:** Click trigger to open/close the picker; click a row to switch mode (check and accent colour move, trigger label updates); click outside or press Escape to dismiss; sidebar rows navigate.

## 2. `article-figma-partnership.webp`

- **Screen name:** Brand partnership hero/poster.
- **Type:** **[NON-APP-WINDOW]** — no app UI at all.
- **Layout regions:** Single full-bleed region. Centred horizontally and vertically: the wordmark "OpenAI", a thin vertical divider, then "Figma".
- **Key components:** Two wordmarks and a hairline divider only. Background is a soft, out-of-focus gradient wash (green, yellow-green, cyan, pale blue) flowing diagonally.
- **Visible states:** Static marketing image; no interactive states.
- **Colours / spacing:** Saturated green-to-cyan gradient background, white text. No controls, borders, or spacing system to extract.
- **Interactions implied:** None. This is article header art.

## 3. `article-plugin-directory.webp`

- **Screen name:** Plugin directory page inside a desktop browser window.
- **Type:** **[APP WINDOW — browser-hosted]** — a complete browser window (traffic lights, tab "ChatGPT", new-tab "+", address bar showing `chatgpt.com/plugins`, back/forward/reload/home, bookmark star) floating over the same starfield backdrop as §1.
- **Layout regions:**
  - Browser chrome across the top.
  - App sidebar (left ~22%): app wordmark, search and sidebar-toggle icons at its top-right, vertical nav, then a "Recents" section.
  - Main content (right ~78%): page heading and subtitle top-left, search field top-right, then a two-column directory list.
- **Key components:**
  - Sidebar nav: New chat, Library, Projects, Scheduled, **Plugins** (selected, light-grey pill background), More (ellipsis), followed by "Recents" heading and four text-only recent items.
  - Main: heading "Plugins", muted subtitle "Work with ChatGPT across your favorite tools.", pill search field "Search plugins".
  - "Featured ›" disclosure row.
  - 14 directory entries in two columns (Google Drive, Outlook Email, Gmail, Teams, Slack, SharePoint, Salesforce MCP, Adobe, Zoom, LinkedIn, Google Calendar, GitHub, Canva, Dropbox). Each entry: rounded-square third-party icon tile, bold name, one-line muted description (truncated with ellipsis), and a "+" add button at the cell's right edge.
- **Visible states:** Plugins nav item selected; nothing installed yet (all "+" buttons); search field empty; descriptions truncated to one line.
- **Colours / spacing:** White main pane, very light grey sidebar, black headings, muted grey descriptions. Colour appears only in the third-party icon tiles. Rows are evenly spaced with generous padding; the two-column grid leaves a wide central gutter.
- **Interactions implied:** Sidebar navigation and recents selection; typing in "Search plugins" filters the list; "Featured ›" expands a section; "+" on an entry adds/connects that plugin; browser back/forward/reload/new-tab.

## 4. `article-work-anywhere-poster.webp`

- **Screen name:** Mobile "Codex" projects screen inside a phone mockup.
- **Type:** **[NON-APP-WINDOW — marketing poster containing a phone UI]** — a smartphone centred on a purple/blue gradient backdrop; the phone's bottom is cropped by the frame. The phone screen itself is app UI, but the image is a poster, not a desktop window.
- **Layout regions:**
  - Poster background: full-bleed purple-to-blue gradient.
  - Phone frame: iOS-style status bar (time "11:30", Dynamic Island pill, cellular/Wi-Fi/battery icons).
  - Screen body: top control row, large title, device-filter chip row, "Projects" heading, project list.
- **Key components:**
  - Two circular white buttons flanking the title area: sliders/menu icon (left), ellipsis "…" (right).
  - Large "Codex" title.
  - Filter chips: "All" (black filled pill, white text — selected); "MacBook Pro" and "iMac" (light-grey pills, each with a small green presence dot and a laptop/monitor icon).
  - Project rows: folder icon, project name ("openai", "superassistant", "codex"), chevron "›", and a muted external/edit icon at the right edge of each row.
- **Visible states:** "All" filter selected; both named devices shown online (green dots); list continues below the crop.
- **Colours / spacing:** White phone screen, black text and selected chip, light-grey unselected chips, green status dots, soft shadows under the circular buttons. Poster background is saturated purple/blue. Mobile spacing is airy; rows are tall.
- **Interactions implied:** Tap a device chip to filter projects by host machine; tap a project row to open it; tap the trailing icon to open/edit on that device; left button opens menu/filters; "…" opens overflow actions.

## 5. `cdn-codex-image-output.png`

- **Screen name:** Task detail — conversation/result summary (left) beside a live generated preview (right).
- **Type:** **[APP WINDOW]** — complete browser-based app window (traffic lights, centred address pill `codex.chatgpt.com`) on a plain light-grey backdrop.
- **Layout regions:**
  - App header: back arrow, task title "Add volume slider to OpenAI.fm", subtitle "acme/acme-prod (applied) · master"; right side icon buttons (bell, upload, archive) and two split buttons: "Open in VS Code" (outline, chevron) and "View PR" (black filled, chevron).
  - Left column (~one third): user prompt bubble, then a completed-work card, then a follow-up composer pinned at the bottom.
  - Right column (~two thirds): tab bar "Preview / Code / Logs" with close "×", containing a simulated web app preview.
- **Key components:**
  - Grey prompt bubble quoting PR feedback (bulleted styling requests and a task line).
  - Collapsible card "Worked for 10m · 2h ago" with chevron; sections **Summary** (3 bullets), **Testing**, **Notes**; "2 files changed" list with file icons, paths, and green "+8" / red "−6" diff counts; thumbs-up/thumbs-down feedback icons.
  - Follow-up composer: pill input "Ask for changes…" with a microphone icon.
  - Preview tabs: Preview (underlined/selected), Code, Logs.
  - Simulated preview content (this is *content inside* the app, not shell chrome): voice-selection cards (Alloy, Ash, Ballad, Coral, Echo, Fable, Onyx, Nova, Sage, Shimmer, Verse, plus a grey shuffle tile), vibe cards (Gourmet Chef, Medieval Knight, Old-Timey, Sincere, Serene, plus a grey refresh tile), a "SCRIPT" text panel with character count, an Affect/Tone/Pronunciation panel, a "VOLUME" full-width slider with knob at ~60%, and three action buttons: DOWNLOAD (grey), SHARE (black), PLAY (orange-red, widest).
- **Visible states:** Task completed (summary present); Preview tab active; one voice card marked selected (small red/orange dot; a few cards show a sparkle/+ marker); one vibe card marked selected; slider set mid-high.
- **Colours / spacing:** Shell is white and light grey with black text and black primary buttons. The preview pane is light grey; its only strong colours are the orange-red PLAY button and tiny green/red diff numbers. Dense but hierarchical: section headings are small and bold, body text is ~13–14px equivalent.
- **Interactions implied:** Tab switching between Preview/Code/Logs; opening split-button menus (Open in VS Code, View PR); collapsing the work log; giving thumbs feedback; typing follow-up changes or dictating (mic); closing the preview pane. Inside the preview: choosing voice/vibe cards, editing script text, dragging the volume slider, download/share/play.

## 6. `cdn-codex-switch-model.png`

- **Screen name:** Model/effort selector popover over a dark editor-embedded composer.
- **Type:** **[CROPPED APP UI]** — dark IDE panel crop; no window chrome. Bottom edge shows an editor status bar.
- **Layout regions:**
  - Background: near-black editor area (left) with a vertical divider.
  - Composer pill anchored bottom-centre, partially covered by the popover.
  - Floating menu (right-of-centre) overlapping the composer, rising from a trigger pill below it.
  - Status bar along the very bottom.
- **Key components:**
  - Menu header "Select model" in muted grey.
  - Seven option rows, each: small brain-like icon, model name in white, effort level in grey ("gpt-5-codex low / **medium** / high", divider, "gpt-5 minimal / low / medium / high").
  - Selected row ("gpt-5-codex medium") has a darker inset background and a check mark at right.
  - Trigger pill below the menu repeats the current selection with a chevron.
  - Composer: placeholder "Ask Codex to do anyth…", circular "+" button, "Auto context" pill with a cursor/pointer icon (mouse pointer is hovering it), white circular send button with up-arrow at the far right.
  - Under-composer controls: laptop icon + "Local" dropdown, robot icon + "Agent" dropdown.
  - Status bar text: "Ln 169, Col 1 · Spaces: 4 · UTF-8 · LF · {} TypeScript" and a bell icon.
- **Visible states:** Menu open; "gpt-5-codex medium" selected; composer empty; hover cursor on "Auto context".
- **Colours / spacing:** Charcoal menu (~#3a3a3a) on near-black background; white primary text, grey secondary text; selected row darker than the menu. Rows are tall (~56px relative) with generous padding; menu corners are large-radius (~20px).
- **Interactions implied:** Click an option to select model+effort (menu closes, trigger label updates); "+" attaches context/files; "Auto context" toggles automatic context; Local/Agent dropdowns switch environment/mode; up-arrow sends; Escape/outside click dismisses the menu.

## 7. `changelog-best-of-n.png`

- **Screen name:** Task composer with parallel-version ("best-of-N") picker open, above a task list.
- **Type:** **[CROPPED APP UI]** — top portion of a light app page; no window chrome.
- **Layout regions:**
  - Composer card occupying the top: large empty text area, toolbar row along its bottom edge.
  - Below: tab row ("Tasks" / "Archive"), then task list rows.
  - Floating dropdown overlapping the toolbar and tab row on the right side.
- **Key components:**
  - Textarea placeholder "Describe a task".
  - Toolbar pills: repository "acme/acme-prod" (window icon, chevron), branch "master" (branch icon, chevron), "3x" (stacked-layers icon, chevron) — the version-count picker; microphone icon at the far right edge (partly cropped).
  - Dropdown card: "1 version", "2 versions", "3 versions" (light-grey highlighted row, check at right, hand cursor hovering it), "4 versions".
  - Tabs: "Tasks" selected with a black underline, "Archive" muted.
  - Task rows: bold title ("Add review reminder to onboarding tasks", "Refactor authentication module…") with muted meta line "2 hours ago · acme/acme-prod".
- **Visible states:** Version picker open with 3 selected/hovered; composer text empty; Tasks tab active.
- **Colours / spacing:** Entirely white/light-grey with black text and grey meta text; hairline pill borders; soft shadow only on the floating dropdown. The textarea is tall, giving the composer a spacious, calm feel.
- **Interactions implied:** Choose 1–4 versions (updates the "Nx" pill label; runs the task multiple times in parallel); repository and branch pickers; voice input via mic; switching Tasks/Archive; opening a task row.

## 8. `changelog-container-caching.png`

- **Screen name:** Abstract line-chart illustration (no title or legend visible).
- **Type:** **[NON-APP-WINDOW]** — marketing/chart art, not a screenshot of any window.
- **Layout regions:**
  - Full-bleed background: blurred cyan/blue/purple/pink gradient with faint, scattered monospaced code fragments around the edges (decorative, mostly illegible).
  - Centre: one wide white rounded-rectangle card (~80% of frame width) containing the chart.
- **Key components:**
  - Single blue line plot. Y-axis labelled "Minute", ticks 0 to 1. X-axis time labels from "15:00" through "Wed 20", "00:00", "03:00", "06:00", "09:00", "12:00".
  - The line stays near 0.8, rises slightly to ~0.9, then drops sharply to ~0.07 and flattens.
  - No legend, title, gridlines, or controls are visible.
- **Visible states:** Static image; the sharp drop is the visual emphasis. No hover/selection state shown.
- **Colours / spacing:** Bright gradient dominates; the white card and single blue line are the only structured elements. Very large corner radius on the card.
- **Interactions implied:** None in-image. If this were a real chart UI, hover would imply tooltips — but nothing here shows that.

## 9. `changelog-environment-setup.png`

- **Screen name:** Environment setup form ("Code execution") with live terminal pane.
- **Type:** **[CROPPED APP UI]** — app panel filling the frame (white rounded panel on black); no OS/browser chrome. Top of the form is cut off mid-section.
- **Layout regions:**
  - Top strip (partially visible): "Sharing" label with a "Select visibility" dropdown pill.
  - Header row: "Code execution" heading + muted "Set up dependencies, lint, and tests."; "Learn more" link with help icon at top-right.
  - Body split into two columns: form (left ~46%) and terminal card (right ~54%, tall).
  - Footer: black "Create environment" button pinned bottom-right.
- **Key components:**
  - Form: "Container image" dropdown set to "universal" + "Preinstalled packages" pill (gear icon); helper text naming the Ubuntu-based image with underlined links ("openai/codex-universal", "Edit workspace directory.").
  - "Environment variables" label + outline "Add +" pill button (hand cursor hovering it); "Secrets" label + identical "Add +" button. Both lists are empty.
  - "Setup script" label + large white monospace textarea containing "npm install"; helper text below, second sentence bold: "Internet is disabled after the setup script runs."
  - Terminal card: dark header "Terminal" with refresh icon, "Connected" text and green dot; monospace log lines (starting test, configuring container, downloading repo, runtime versions for Python/Node/Ruby/Rust/Go/Swift with version links highlighted in purple/blue, shell commands, "Finalizing container setup", "Test complete", yellow-green prompt `/workspace/codex-sandbox$`, block cursor).
  - Floating black pill "▶ Re-run setup script" overlapping the terminal's middle-right.
- **Visible states:** Terminal connected and test completed (idle prompt); visibility not yet chosen (placeholder dropdown); no env vars or secrets added.
- **Colours / spacing:** White form on a light-grey inset panel; dark charcoal terminal provides the single strong contrast block; black primary CTA. Labels are semibold, helper text muted grey; inputs are pill/rounded rectangles; the textarea is tall.
- **Interactions implied:** Set visibility; change container image; view preinstalled packages; add environment variables/secrets; edit the setup script; "Learn more"; re-run the setup script in the terminal; "Create environment" submits. Terminal streams setup output live.

## 10. `changelog-image-input.png`

- **Screen name:** Task composer with an attached image, mode switch "Ask / Code".
- **Type:** **[CROPPED APP UI]** — a single composer card centred on the same gradient/code marketing background as §8. No window chrome.
- **Layout regions:**
  - One wide white rounded card (~86% of frame width) centred vertically.
  - Inside, top to bottom: attachment thumbnail, prompt text, toolbar row.
  - Background: blue/purple gradient with faint code fragments (decorative).
- **Key components:**
  - Attachment thumbnail: small rounded collage of tiny photos at top-left of the card, with a black circular "×" remove badge overlapping its top-right corner.
  - Prompt text (two lines, text cursor visible): "Update the carousel images to a grid layout like in the screenshot. The grid should be 1x2x2 and the overflow counter should be on the last image."
  - Black tooltip pill above the "+" button: "Add images and files" (hand cursor on the button).
  - Toolbar: circular "+" button; repository picker "acme/acme" (laptop icon, chevron); branch picker "master" (branch icon, chevron); versions picker "1x" (stacked icon, chevron, muted); right side: microphone icon, outline pill "Ask", black filled pill "Code".
- **Visible states:** One attachment present; "Code" mode selected over "Ask"; composer focused (caret in text); "1x" indicates single-version runs.
- **Colours / spacing:** White card, black text, black primary ("Code") button, grey icons for the muted pickers; colours only in the thumbnail and the marketing background. Generous internal padding (~28px relative); toolbar pills are fully rounded. Card radius is large (~36px relative).
- **Interactions implied:** "+" opens an image/file picker (tooltip explains it); "×" removes the attachment; repo/branch/version pickers change run context; mic dictation; "Ask" vs "Code" chooses the response mode before submitting.

## 11. `changelog-internet-access.png`

- **Screen name:** Environment settings subsection — "Agent internet access" toggle (continuation of the form in §9).
- **Type:** **[CROPPED APP UI]** — bottom-left crop of a settings panel; right and bottom edges are cut off (helper text truncates mid-sentence at the frame edge). A sliver of blue marketing gradient is visible at the left/bottom outside the panel.
- **Layout regions:**
  - Top: bottom edge of a white textarea, then two helper lines about the setup script.
  - Middle: section heading "Agent internet access" with a segmented Off/On control beneath it.
  - Bottom: explanatory helper text (truncated on the right by the crop).
- **Key components:**
  - Helper text: "The setup script runs at the start of every task, after the repo is cloned." followed by bold "Network access is always enabled for this step."
  - Segmented control: pill track containing "Off" (selected — white pill, black text) and "On" (unselected — grey text on the grey track).
  - Helper text under the control: "Internet access will be disabled after setup. Codex will only be able to use dependencies insta[ll]… script." (cut off).
- **Visible states:** "Off" selected; the explanatory text matches the Off state (access disabled after setup; only installed dependencies usable).
- **Colours / spacing:** Light-grey inset panel, white selected segment, black heading, grey body text. The toggle is a wide pill (~180×48 relative) with large vertical gaps between heading, control, and helper text.
- **Interactions implied:** Tap "On" or "Off" to allow/block agent internet after setup; the helper paragraph updates to describe the consequence of the chosen setting.

---

## Build implications for our desktop shell

Patterns worth carrying into the AgentStore desktop shell (described generically; nothing here assumes copying names, icons, imagery, or third-party branding):

1. **Window and shell skeleton.** Standard platform window chrome (do not draw fake traffic-light buttons on Windows), a persistent left sidebar + main pane split, and a calm near-white (light theme) / near-black (dark theme) surface pair. Decorative backdrops seen in the references (starfield, gradients, scattered code) belong to marketing pages — keep them out of the app shell entirely.

2. **Sidebar mode/workspace picker (§1, §3, §4).** A large pill trigger at the top of the sidebar opens a popover card of selectable options; each option is a title + one-line muted subtitle, with the active option showing a check and a tinted row. Reuse this exact pattern for switching workspace/agent-mode contexts in our sidebar, with selected state never conveyed by colour alone.

3. **Directory/catalog list (§3).** The two-column directory — heading + pill search field top-right, section disclosure ("Featured ›"-style), rows of icon tile + name + single-line truncated muted description + trailing "+" action — maps directly onto an agent/plugin catalog. For AgentStore, the trailing action must not be a blind one-click install: it should lead to a detail/permission-review step showing publisher, exact version, and requested permissions in plain language before anything is saved.

4. **Composer as the primary input surface (§5, §6, §7, §10).** A large rounded composer with an internal bottom toolbar is the recurring centrepiece: attach "+" button with a tooltip naming it ("Add images and files"-style plain label), context toggles, repository/workspace picker, branch/environment picker, a versions/run-count picker ("1x/3x"), a model+effort picker, microphone input, and a mode segment (e.g. Ask vs Act/Code) ending in a filled primary button or a circular send button. Attachment chips sit above the text with a circular "×" remove badge; the text caret remains visible while openers are used.

5. **One consistent popover/menu system (§1, §6, §7).** Floating menus share: large radius (~20px), hairline border, soft shadow, tall rows (~48–56px), muted secondary text (effort levels, subtitles), a divider between groups, selected row in a darker/tinted inset with a right-aligned check, and anchoring to their trigger pill (which repeats the current choice). Menus must reposition rather than overflow at narrow window widths, return focus to the trigger on close, support keyboard navigation/Escape, and show hover and selected as distinct states.

6. **Task/run detail split view (§5).** A completed run reads as: left conversation column (prompt bubble, collapsible "worked for Xm" summary card with Summary/Testing/Notes sections, files-changed list with green/red diff counts, thumbs feedback, follow-up composer pinned at the bottom) beside a right result pane with Preview/Code/Logs-style tabs. For AgentStore this becomes: run log (who/what/when/result, visible to the owner) beside the agent's output/preview, with the same follow-up composer pattern. Split buttons in the header ("Open in…", "View PR"-style) are a good pattern for handing work to external tools.

7. **Environment/permissions form with live output (§9, §11).** Two-column layout: labelled form fields on the left (dropdowns, "Add +" pills for env vars/secrets — secret values masked and never echoed, a monospace setup-script textarea) and a dark terminal/output card on the right with a connection status (refresh icon + "Connected" + green dot), streamed monospace log lines, a floating "Re-run" pill action, and honest helper text about when network access applies. Security-relevant choices use a labelled segmented Off/On control whose explanatory paragraph updates with the selection and states the consequence in plain language; the primary submit stays pinned bottom-right. Deny-by-default: internet/permissions off until the user explicitly enables them.

8. **Run-count ("best-of-N") as a first-class picker (§7, §10).** Parallel versions are controlled from the composer toolbar pill ("3x"/"1x") opening a short numbered menu with a check on the current count. If AgentStore offers multiple candidate runs/outputs, reuse the pill + numbered menu and a Tasks/Archive-style tab pair (selected tab underlined) above the run list, with each row showing title + relative time + source context in muted text.

9. **Model/effort-style secondary text in menus (§6).** Where a choice has a qualifier (effort, price tier, version), render the qualifier in muted grey after the main label inside the menu row, keep the trigger pill echoing the full current selection, and group related options behind a divider with a muted group header. The same row anatomy serves model selection and agent/version selection.

10. **Mobile/companion elements are posters, not desktop patterns (§4).** The host-filter chips ("All" + online devices with green presence dots) and circular top buttons are only relevant if a companion app is built later; on desktop, the equivalent is a sidebar filter/segmented control. Do not import phone chrome, Dynamic Island, or poster gradients into the desktop shell.

11. **States to implement beyond the screenshots.** The references show only happy-path moments. The shell still needs explicit designs for: empty search/no results, closed vs open menus, attachment present vs absent, terminal streaming/reconnecting/error, segmented-control consequence text for both values, truncated descriptions with full text available in detail, narrow-window popover repositioning, and permission-denied/unauthenticated states — each with visible focus, 44px targets, and text alternatives to colour/check indicators.

12. **Non-app images to exclude from the shell.** §2 (partnership gradient lockup), §8 (chart over gradient/code art), and the marketing backdrops in §1, §3, §4, §10 are article/page decoration. They contribute no layout patterns; the chart in §8 in particular shows no legend, title, or interactivity, so any future metrics view in our shell needs its own designed states (axis labels, sampling note, date/sample-size disclosure) rather than borrowing this artwork.
