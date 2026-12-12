# Codex reference image analysis — Part 6

Source images viewed with the read tool from `C:\Users\DELL\AppData\Local\Temp\opencode\codex-ref\app\`.
Descriptive only. Interactions are labelled **implied** where no action is shown in progress.
Text truncated by an image crop is noted as truncated; it is not reconstructed.
Exact colour values were not sampled; colours below are described by appearance.

Window classification summary:

| # | File | Classification |
|---|---|---|
| 1 | `video-poster-chatgpt-work-select.webp` | **Non-app-window** — cropped Chat/Work selector and composer on a poster frame |
| 2 | `video-poster-data-analysis-cleaning-csv.webp` | **Non-app-window** — composite of a cropped macOS app window and an overlapping Finder window, mid-drag |
| 3 | `video-poster-data-analysis-fraud-spike.webp` | **Non-app-window** — same composite pattern, file already dropped into the composer |
| 4 | `video-poster-dots-demo-codex-tasks.webp` | **Non-app-window** — marketing composite: macOS app window plus phone mockup on a white background |
| 5 | `video-poster-draft-prds.webp` | **Non-app-window** — cropped composer only, on a plain background |
| 6 | `video-poster-feedback-synthesis.webp` | **Non-app-window** — composite of a cropped macOS app window and an overlapping Finder window, mid-drag |
| 7 | `video-poster-proactive-teammate.webp` | **Non-app-window** — cropped composer only, on a plain background |
| 8 | `windows-codex-windows-dark.webp` | **App window (key)** — complete Windows app window, dark theme, on a desktop wallpaper |
| 9 | `windows-codex-windows-light.webp` | **App window (key)** — same Windows app window, light theme, identical content and state |
| 10 | `work-cloud-computer-permissions.webp` | **Non-app-window** — isolated permissions modal dialog, no window chrome |

---

## 1. `video-poster-chatgpt-work-select.webp`

- **Screen name:** Chat/Work mode select with an empty "What's on the agenda today?" composer.
- **Window flag:** **Non-app-window.** A cropped poster frame: a blue/purple gradient band across the top, white space below, and the right edge of the composer cut off. No window chrome, sidebar, title bar, or conversation area is visible.
- **Layout regions:**
  - Top edge: a horizontal blue-to-purple gradient strip occupying roughly the top tenth of the frame, with faint lighter speckles in it.
  - Upper centre-right: a segmented pill control.
  - Lower centre: a single centred heading line.
  - Bottom: a wide horizontal composer pill, cropped at the right edge of the frame.
  - Large empty white space between the segmented control and the heading.
- **Key components:**
  - Segmented control: a light-grey rounded track holding two labels — "Chat" on a white pill with black text and a soft shadow, and "Work" in plain grey text beside it.
  - Heading: "What's on the agenda today?" in black, centred.
  - Composer: "+" icon at the left; grey placeholder "Ask ChatGPT"; at the right "Instant" in grey followed by a chevron-down; a further voice/microphone-style glyph is partially visible at the extreme right edge, cut off by the crop.
  - A large black arrow cursor with a white outline, pointing up-left, sits left of the heading. It reads as a video/poster cursor overlay rather than an operating-system cursor at native size.
- **Visible states:** "Chat" segment selected (white pill, black text, shadow); "Work" unselected; composer empty with placeholder showing; model/mode label set to "Instant".
- **Colors/spacing:** White body; saturated blue/purple only in the top gradient band; black heading text; mid-grey placeholder and secondary labels. Very large corner radius on the segmented track and composer; soft shadows under the selected segment and composer only. Wide letter-spaced empty areas dominate the frame.
- **Interactions implied:** Click "Work" to switch modes; click "+" to attach/add; type in the composer; open the "Instant" dropdown; use the partially visible voice control at the right.

## 2. `video-poster-data-analysis-cleaning-csv.webp`

- **Screen name:** New-chat composer ("What will you build?") during a Finder drag-and-drop of a CSV file.
- **Window flag:** **Non-app-window.** A video-poster composite of two overlapping windows: a cropped macOS app window behind, and a dark Finder window in front at bottom-right. The app window's top chrome is visible but its sides and bottom are cropped by the frame and by the Finder window.
- **Layout regions:**
  - App window, background: title-bar strip at the very top (faded traffic-light dots, sidebar and navigation icons, "New chat", overflow "…", a blue account/control icon with chevron and a window icon at the right).
  - App window, centre: heading, project pill, and composer stacked vertically in the middle of a largely empty white window.
  - Below the composer: a single text row, left-aligned under the composer.
  - Foreground, bottom-right: the Finder window ("data"), overlapping the composer's lower-right corner and the area below it.
- **Key components:**
  - Heading "What will you build?" in black, centred.
  - Project pill directly beneath it: folder icon, text "data-analysis-clean-messy-csv", chevron-down, on a light-grey pill.
  - Composer, in its drag-over state: pale blue fill across the whole bar; faint placeholder text at top-left reading "Ask Codex anything, @ to add files, / for comm…" (truncated behind the dragged item).
  - Dragged file label centred in the composer: a blue chip with white text "marketplace-risk-rollout-export.csv", partly covering the placeholder.
  - Drag tooltip beneath the chip: a small white rounded label reading "Hold [Shift⌄] to drop", with a black arrow cursor over it.
  - A green circular badge with a white "+" at the composer's bottom edge, centred under the cursor.
  - Composer bottom row: "+" at left; a shield/alert icon followed by "Full access" in orange-red and a chevron-down; at the right "GPT-5.4" with chevron-down and a further label beginning "Medi…" (truncated behind the Finder window); a grey circular send arrow is partly covered.
  - Below the composer: "+" followed by "Connect your favorite apps to Codex" in grey.
  - Finder window: dark charcoal/black surface; red/yellow/green traffic lights and the title "data" at top-left; "»" and magnifier icons in circles at top-right; column header "Name"; one selected row — solid blue with a white document icon and white text "marketplace-risk-rollout-export.csv"; several dark striped empty rows below.
- **Visible states:** Drag in progress, file not yet dropped; composer highlighted pale blue as a drop target; source file selected in Finder; drag instruction tooltip visible; send control obscured/muted behind the Finder window.
- **Colors/spacing:** White app background; pale blue reserved for the drag-over composer; solid blue for the dragged chip and Finder selection; orange-red only for "Full access"; green only for the circular "+" drag badge. The Finder window is near-black, contrasting sharply with the white app. Composer is a wide rounded rectangle with large corner radius and generous padding; the Finder window overlaps its bottom-right corner.
- **Interactions implied:** Drag the CSV from Finder onto the composer; hold Shift to drop (copy/move semantics implied by the tooltip); release to attach the file; switch the project pill; open "Full access", model, and effort dropdowns; click "Connect your favorite apps to Codex"; search or expand in Finder.

## 3. `video-poster-data-analysis-fraud-spike.webp`

- **Screen name:** New-chat composer ("What will you build?") immediately after a CSV file has been dropped in.
- **Window flag:** **Non-app-window.** Same composite pattern as image 2: a cropped macOS app window behind a dark Finder window at bottom-right. The app window's top-left traffic lights and navigation icons are visible; the right and bottom are cropped/covered.
- **Layout regions:**
  - App window top strip: faded traffic lights, sidebar toggle, back arrow, forward arrow, compose/pencil icon, "New chat" and overflow "…"; blue account icon with chevron and window icon at top-right.
  - Centre: heading, project pill, composer, and the "Connect your favorite apps" row, stacked in the middle of an otherwise empty white window.
  - Foreground bottom-right: Finder window overlapping the composer's right end, as in image 2.
- **Key components:**
  - Heading "What will you build?", centred, black.
  - Project pill beneath it: folder icon, "data-analysis", chevron-down — a shorter name than image 2's pill.
  - Composer, now in its normal white state: an attached-file chip at the top-left inside the composer, reading "marketplace-risk-model-rollout-su…" (truncated with ellipsis) with a document icon; below it the full placeholder "Ask Codex anything, @ to add files, / for commands, $ for skills" in grey.
  - Composer bottom row: "+" at left; alert/shield icon with "Full access" in orange and chevron-down; "GPT-5.4" with chevron-down at the right.
  - A black arrow cursor sits centre-composer above a green circular badge with a white "+" overlapping the composer's bottom border — the tail end of the drag gesture, still shown after the drop.
  - Below the composer: "+" and "Connect your favorite apps to Codex" in grey.
  - Finder window: same dark appearance as image 2 — coloured traffic lights, title "data", "»" and magnifier icons, "Name" header, and a blue selected row "marketplace-risk-model-rollout-summer26.csv" with a document icon; dark striped empty rows below.
- **Visible states:** File successfully attached (chip present at the top of the composer, placeholder restored, composer no longer blue); Finder file still selected; composer text area empty and awaiting a typed instruction; send button covered by the Finder window.
- **Colors/spacing:** White app and composer surfaces; orange only for "Full access"; green only for the drag badge; blue only in the Finder selection row and the small top-right account icon. Same wide rounded composer, centred stack, and Finder overlap as image 2.
- **Interactions implied:** Type a request referring to the attached CSV; use "@" to add more files, "/" for commands, "$" for skills (per the placeholder); change project, access level, or model via the dropdowns; click "Connect your favorite apps to Codex". The still-visible green "+" badge implies the drag has just completed.

## 4. `video-poster-dots-demo-codex-tasks.webp`

- **Screen name:** Chat with an assistant character ("Alfred") asking it to spin up Codex tasks — shown on desktop and phone.
- **Window flag:** **Non-app-window.** A marketing composite: a macOS app window and an iPhone mockup side by side on a plain white background. The desktop window has visible traffic lights and chrome, but the overall image is a presentation composite, and the desktop window's right side is overlapped by the phone.
- **Layout regions:**
  - Desktop window (left/centre, roughly three quarters of the width): title bar, a narrow icon rail, a sidebar list, and a main conversation pane; a composer pinned at the pane's bottom.
  - Phone mockup (right): a phone frame overlapping the desktop window's right edge, showing the same conversation in a single-column layout.
  - White presentation background surrounds both devices.
- **Key components:**
  - Desktop title bar: red/yellow/green traffic lights, back/forward arrows; "…" , a layout/panel icon, and "+" at the right.
  - Icon rail (far left of the window): a house icon in a dark selected tile at top; below it a clock, a stacked-squares, an "@", and a box/gift-style icon in a vertical column; a small circular avatar at the very bottom.
  - Sidebar: header "Codex" with a chevron-down, plus two small icons at its right (one resembling a filter/new-item control, one a magnifier); a "New chat" row with a pencil icon; a selected row with a small yellow character avatar and the name "Alfred" on a light-grey highlight; section labels "Pinned", "Projects", "Recents" in grey; under Projects a folder row "chat-app"; under Recents a row "Fix chat scrolling" with a small circular-refresh/spinner icon at its right; a "Show more" text row.
  - Main pane header: a yellow blob/teardrop character avatar (round glasses-like eyes, bow tie, holding a small grey rectangle) centred at the top, with a white pill label "Alfred" beneath it.
  - Conversation: a centred grey timestamp "Today 9:41 AM"; a yellow, right-aligned user bubble reading "Can you spin up three Codex tasks: fix chat scrolling, add keyboard shortcuts, and improve the empty state?"; a light-grey, left-aligned reply bubble "On it. I'll start a separate Codex task for each and keep you posted."; below it a white outlined pill with a spinner icon and the text "Fix chat scrolling".
  - Desktop composer: a long white pill at the pane bottom — "+" at left, grey placeholder "Send message", a microphone icon, and a solid black circular button with a white up-arrow.
  - Phone screen: status bar showing "9:41", a centred pill-shaped cutout, and signal/wifi/battery icons; a hamburger/rail icon at top-left and a phone/handset icon at top-right; the same Alfred avatar and label; the same timestamp; a grey bubble "Hey! What can I take off your plate?"; the same yellow user bubble and grey reply (text wraps more narrowly); a bottom composer pill with "+ Message" and a microphone icon.
- **Visible states:** "Alfred" conversation selected in the sidebar; one Codex task ("Fix chat scrolling") shown as started/running (spinner in both the Recents row and the task pill); the other two requested tasks not yet shown; phone and desktop showing the same conversation at the same timestamp.
- **Colors/spacing:** White surfaces throughout; yellow used for the user bubble and the character avatar; light grey for the reply bubble, selected sidebar row, and section labels; black reserved for the send button and the selected rail tile. Large radii on bubbles, pills, window, and phone frame; generous white space inside the conversation pane; the phone overlaps the desktop window, so part of the desktop's right side (and any content there) is hidden.
- **Interactions implied:** Switch rail sections (home, history, tasks, mentions, and the box icon); open "New chat"; select the Alfred conversation; expand "Show more"; open the "Fix chat scrolling" task pill or its Recents row; send a message or use voice input; on the phone, open the rail via the top-left icon or start a call via the top-right icon, and continue the same conversation from the mobile composer.

## 5. `video-poster-draft-prds.webp`

- **Screen name:** Composer with a fully typed PRD request containing inline app mentions.
- **Window flag:** **Non-app-window.** A cropped composer on a plain white background. No window chrome, sidebar, or conversation area is visible.
- **Layout regions:**
  - Upper centre: one centred heading line.
  - Below it, spanning most of the frame width: a tall, multi-line rounded-rectangle composer ("What should we work on?" block).
  - Large empty white space above and below.
- **Key components:**
  - Heading "What should we work on?" in black, centred.
  - Composer text, left-aligned, wrapping over three lines: "Create a PRD [Documents] for DocForge Studio using the [Linear] "DocForge Studio" project and [Slack] #DocForge-Channel-PRD, include problem, users, goals/non-goals, requirements, UX, tech, metrics, launch, risks, open questions, decisions, create a timeline, and source appendix."
  - Inline mentions inside the sentence, each with a small brand icon followed by coloured text: "Documents" in blue with a blue document icon; "Linear" in purple-blue with a black rounded-square icon; "Slack" in purple with the Slack asterisk icon; the channel name "#DocForge-Channel-PRD" follows in plain black text.
  - Composer bottom row: "+" at the far left; a gear/settings icon followed by "Custom" in grey and a chevron-down; at the right "5.5" in black followed by "Extra High" in grey and a chevron-down; a microphone icon; a solid black circular send button with a white up-arrow.
- **Visible states:** Prompt fully typed and unsent; send button active (solid black); configuration set to "Custom"; effort set to "Extra High" for model "5.5".
- **Colors/spacing:** White composer on white background, separated by a hairline border and soft shadow; black body text; grey for secondary controls; brand colours appear only inside the inline mentions. Very large corner radius; the text area grows to three lines while the control row stays pinned at the composer's bottom.
- **Interactions implied:** Edit the typed prompt; click an inline mention ("Documents", "Linear", "Slack") to open or re-target that source; "+" attaches files/context; "Custom" opens a configuration dropdown; "5.5 Extra High" opens model/effort dropdowns; microphone for voice input; up-arrow sends the request.

## 6. `video-poster-feedback-synthesis.webp`

- **Screen name:** New-chat composer during a Finder drag-and-drop of a Markdown feedback file.
- **Window flag:** **Non-app-window.** Same poster composite as images 2–3: a cropped macOS app window behind, with a dark Finder window overlapping at bottom-right (here cropped by the frame's right and bottom edges, and visually faded/inactive). No complete window is shown.
- **Layout regions:**
  - App window, background: only the central column is visible — heading, project pill, composer — on a white field; the app window's own chrome is barely visible at the top (faded dots at the very top-left corners of the frame).
  - Centre: heading, project pill, and composer stacked vertically; the whole composer is rendered in its pale-blue drag-over state.
  - Below the composer: the "Connect your favorite apps" row, muted.
  - Foreground bottom-right: the Finder window ("data"), cut off by the right and bottom frame edges, overlapping nothing but white space in this crop.
- **Key components:**
  - Heading "What will you build?" in black, centred.
  - Project pill beneath it: folder icon, "alpha-testing", chevron-down, on light grey.
  - Composer in drag-over state: pale blue fill; faint placeholder at top-left, "Ask Codex anything, @ to add files, / for comman…" (truncated/covered).
  - Dragged file chip centred in the composer: blue chip with white text "alpha-team-workspaces-feedback-notes.md".
  - Drag tooltip under the chip: white rounded label "Hold [Shift] to drop", its middle partially covered by a large black arrow cursor with white outline.
  - Green circular badge with a white "+" overlapping the composer's bottom border under the cursor.
  - Composer bottom row, all faded: "+" at left; alert icon with "Full access" in pale orange-red and chevron-down; "GPT-5.4" with chevron-down; "Medium" with chevron-down; a microphone icon; a grey circular up-arrow send button.
  - Below the composer: "+" and "Connect your favorite apps to Codex" in muted grey.
  - Finder window: dark surface with three faded grey title-bar dots (inactive appearance, unlike the coloured dots in images 2–3), the title "data" in grey, a "Name" column header, and one visible row — document icon plus truncated text "alpha-team-workspaces-feedb…".
- **Visible states:** Drag in progress, file not yet dropped; composer in pale-blue drop-target state; Finder window inactive/faded while the drag is sourced from it; send button muted grey (composer has no typed text or attached file yet); model/effort controls visible but faded.
- **Colors/spacing:** White app background; pale blue only for the drag-over composer; blue for the dragged chip; green only for the "+" drag badge; orange-red only for "Full access"; the Finder window is dark charcoal with greyed chrome. Same wide, large-radius composer and centred stack as images 2–3; in this crop the Finder window sits lower and is cut by the frame.
- **Interactions implied:** Drag the Markdown file from Finder onto the composer; hold Shift to drop; release to attach; switch the "alpha-testing" project; change access, model ("GPT-5.4"), or effort ("Medium") via dropdowns; connect favourite apps via the row below; voice input once the composer becomes active.

## 7. `video-poster-proactive-teammate.webp`

- **Screen name:** Composer with a typed request mentioning four connected apps.
- **Window flag:** **Non-app-window.** A cropped composer on a plain white background. No window chrome, sidebar, title bar, or conversation area is visible; only a sliver of a top bar is hinted at the extreme top edge.
- **Layout regions:**
  - Upper centre: heading line.
  - Directly beneath it: the project pill.
  - Below that: a wide single-line rounded composer spanning most of the frame width.
  - Directly under the composer, left-aligned: one secondary text row.
  - Large empty white space above and below the stack.
- **Key components:**
  - Heading "What will you build?" in black, centred.
  - Project pill: folder icon, "work", chevron-down, on light grey.
  - Composer text, left-aligned on one line and ending mid-sentence with a visible text cursor: "Can you check [Slack], [Gmail], [Google Calendar], and [Notion] and tell me what need" — the sentence is incomplete and the caret sits after "need".
  - Four inline app mentions as lavender pills with icons and purple text: Slack (colourful asterisk icon), Gmail (multicolour "M" icon), Google Calendar (calendar icon), Notion ("N" icon); commas and the word "and" appear as plain black text between the pills.
  - Composer bottom row: "+" at left; alert/shield icon with "Full access" in orange and chevron-down; at the right "GPT-5.4" with chevron-down, "Medium" with chevron-down, a microphone icon, and a solid black circular send button with a white up-arrow.
  - Row below the composer: "+" followed by "Connect your favorite apps to Codex" in grey.
- **Visible states:** Typing in progress (incomplete sentence, caret visible at the end); four app mentions already inserted as tokens; send button active (solid black); project "work", model "GPT-5.4", effort "Medium", access "Full access".
- **Colors/spacing:** White composer and background with a hairline border and soft shadow; black body text; lavender fill with purple text reserved for mention tokens; orange only for "Full access"; black only for the send button. Large corner radii on the composer and project pill; mention pills are smaller, fully rounded chips inset on the text line.
- **Interactions implied:** Continue typing the request; click a mention pill to open, edit, or remove that app reference; "+" attaches files/context; open the project, access-level, model, or effort dropdowns; use voice input; send via the up-arrow; click "Connect your favorite apps to Codex" below the composer to add more app sources.

## 8. `windows-codex-windows-dark.webp`

- **Screen name:** Codex desktop app on Windows — a completed coding thread ("Add all system fonts to selector") with its transcript, in dark theme.
- **Window flag:** **App window — key reference.** A complete Windows application window centred on a blue/purple desktop-wallpaper background. Windows window controls (minimise, maximise, close) are visible at the top-right of the title bar; the window has rounded corners and a drop shadow over the wallpaper. This and image 9 are the only images in this set showing a full, real app window.
- **Layout regions:**
  - Title bar: app icon and "Codex" at the top-left; "–", "□", "✕" window controls at the top-right.
  - Left sidebar (roughly the left quarter of the window), dark navy/charcoal: top navigation rows, a recent-threads list, a "Threads" section with project folders, and a "Settings" row pinned at the very bottom.
  - Main pane (roughly the right three quarters), near-black: a thread header row; a scrolling transcript of muted command lines and assistant paragraphs; a "Worked for…" divider; a file-change summary card; and a composer block pinned at the bottom with a thin status footer beneath it.
  - The wallpaper (blue at the left fading to deep blue/purple at the right) is visible only outside the window.
- **Key components:**
  - Sidebar top: a small sidebar-toggle icon; "New thread" with a pencil icon; "Automations" with a clock icon; "Skills" with a grid icon.
  - Sidebar recent list: a spinner icon with truncated "Pivot to ta…" and a green pill "Awaiting approval", a share/external icon, and "5m"; a sparkle icon with "Regenerate Codex changelog" and "7m"; a blue dot with "Fix DX-1181" and "8m"; a sparkle icon with "Brainstorm ideas for new feature" and "7m".
  - Sidebar "Threads" section: grey section label with two small icons at its right (a new-thread/panel icon and a filter/sort icon); folder rows "developers-website" and "QuickEdit"; a selected pill row "Add all system fonts to selec…" (truncated) with "+1 -9" in green/red and "6m"; a folder row "burger-restaurant"; an "Add project" row with a folder-plus icon.
  - Sidebar bottom: a gear icon with "Settings".
  - Main header row: bold white title "Add all system fonts to selector", the project name "QuickEdit" in grey, and an overflow "…" menu; at the right a play/triangle icon, an outlined pill "Open" with a purple editor icon and chevron-down, an outlined pill "Hand off" with a swap icon, an outlined pill "Commit" with a branch icon and chevron-down, then small icons for a new window/panel, a diff total "+889 -0" (green/red), and a share/external icon.
  - Transcript: repeated muted-grey command lines, each beginning "Ran $i=1; Get-Content Views\MainPage.xaml.cs | ForEach-Object { if ($i -ge N -and $i -le M)…" and truncating at the right edge of the pane (visible ranges include 1–260, 260–460, 80–105, 1–220, 220–460, 84–100, 460–560, and one line beginning "Ran $mainPageXaml = @' <Page x:Class=…"); a line "Ran git diff -- Views\MainPage.xaml Views\MainPage.xaml.cs for 1s"; white assistant paragraphs between them ("The source edits are in place. I'm checking the diff now for correctness, then I'll run a build to catch any WinUI or interop issues from the new font enumeration path." and "The code is consistent on inspection. I'm building now to catch any WinUI/XAML or interop compile issues before I hand this back."); a muted line "Ran dotnet build QuickEdit.csproj for 13s".
  - Duration divider: a hairline rule with centred grey text "Worked for 6m 40s".
  - Final outcome paragraphs in white, with blue inline file links ("MainPage.xaml", "MainPage.xaml.cs" several times) describing the completed change and a successful build with "0 warnings and 0 errors".
  - Change summary card: a dark-grey rounded rectangle — "1 file changed" at the left, an "Undo" action with a return-arrow icon at the right, and a row below reading "Views/MainPage.xaml" followed by "+1 -9" in green/red.
  - Composer block: a dark rounded rectangle with the placeholder "Ask for follow-up changes" at the top (its first letter is obscured by the text caret, showing as "…sk for follow-up changes"); bottom row with "+" at left, "GPT-5.3-Codex" and chevron-down, "Extra High" and chevron-down in grey, a microphone icon, and a muted grey circular up-arrow send button.
  - Status footer beneath the composer: a computer icon with "Local" and chevron-down; a shield icon with "Default permissions" and chevron-down at the left; a branch icon with "main" and chevron-down and a small refresh/spinner icon at the right.
- **Visible states:** Dark theme throughout; the "Add all system fonts to selector" thread selected in the sidebar; task completed (duration divider, outcome summary, "1 file changed" card with "Undo" available); one recent thread awaiting approval (green pill); composer empty with a muted/disabled send button; environment "Local", permissions "Default permissions", branch "main". Note the header diff total (+889 -0) does not match the selected thread's per-thread count (+1 -9) — both are shown as separate figures in different places.
- **Colors/spacing:** Sidebar deep navy-charcoal; main pane near-black; white primary text; muted grey for command lines, timestamps, and secondary labels; blue only for inline file links and the small status dot; green/red reserved for diff counts and the green "Awaiting approval" pill; purple only in the "Open" pill's editor icon. Dense, small type in the transcript with wider paragraph spacing for the assistant's prose; hairline dividers instead of shadows inside the window; large radii on the composer, change card, and header pills; the window itself has rounded corners over the wallpaper.
- **Interactions implied:** Create a new thread; open Automations or Skills; select a recent thread or a project folder; add a project; open Settings; run/play from the header; open the project in an editor ("Open" dropdown); hand off the thread; commit via the "Commit" dropdown; use the overflow menu; open the share/external actions; click inline file links in the outcome text; undo the file change; type a follow-up in the composer ("+" to attach, microphone for voice, model/effort dropdowns, send when text is present); change "Local" environment or "Default permissions" via their dropdowns; switch the "main" branch; minimise/maximise/close the window.

## 9. `windows-codex-windows-light.webp`

- **Screen name:** Same Codex Windows thread ("Add all system fonts to selector") in light theme — identical content, layout, and state to image 8.
- **Window flag:** **App window — key reference.** The same complete Windows app window on the same blue/purple wallpaper, rendered in light theme. Windows controls (minimise, maximise, close) at the top-right of the title bar; "Codex" with its blue/purple orb icon at the top-left.
- **Layout regions:** Identical to image 8 — title bar; left sidebar (about a quarter width) with navigation rows, recent threads, "Threads" projects, and "Settings" pinned at the bottom; main pane (about three quarters) with header row, transcript, duration divider, outcome paragraphs, change card, composer, and status footer.
- **Key components:** Identical to image 8, item for item: "New thread", "Automations", "Skills"; recent rows "Pivot to ta…" with green "Awaiting approval" pill and "5m", "Regenerate Codex changelog" 7m, "Fix DX-1181" 8m (blue dot), "Brainstorm ideas for new feature" 7m; "Threads" with "developers-website", "QuickEdit", the selected truncated row "Add all system fonts to selec…" with "+1 -9" and "6m", "burger-restaurant", "Add project"; main header with title, "QuickEdit", "…", play icon, "Open", "Hand off", "Commit", panel icon, "+889 -0", share icon; the same "Ran $i=1; Get-Content…" command lines truncated at the pane's right edge; the same two progress paragraphs and outcome paragraphs with blue "MainPage.xaml" / "MainPage.xaml.cs" links; "Worked for 6m 40s" divider; "1 file changed" card with "Undo" and "Views/MainPage.xaml +1 -9"; composer with "Ask for follow-up changes", "+", "GPT-5.3-Codex", "Extra High", microphone, and a grey circular send button; footer "Local", "Default permissions", "main".
- **Visible states:** Identical to image 8 — selected thread, completed task with Undo available, one thread awaiting approval, empty composer with muted send button, "Local" environment, "main" branch. The only difference between the two images is the theme.
- **Colors/spacing:** White main pane and composer; very light grey sidebar and change-card surfaces; black primary text; light/mid grey for command lines and timestamps; blue links and status dot; green/red diff counts; the "Awaiting approval" pill is pale green with dark green text; header pills ("Open", "Hand off", "Commit") are white with hairline borders (more visible here than in the dark theme, where they rely on subtle dark fills). Same dense transcript rhythm, hairline dividers, large radii, and rounded window corners over the wallpaper as image 8.
- **Interactions implied:** Identical to image 8 — sidebar navigation and thread/project selection, "Add project", "Settings", header actions (run, Open, Hand off, Commit, overflow, panel, share), inline file links, "Undo", the follow-up composer with attach/voice/model/effort/send, and the "Local" / "Default permissions" / "main" dropdowns in the footer.

## 10. `work-cloud-computer-permissions.webp`

- **Screen name:** "Do more with Work in the cloud" — cloud computer/browser/network permission opt-in modal.
- **Window flag:** **Non-app-window.** An isolated modal dialog card only. No window chrome, sidebar, or surrounding app is visible; the card floats on a black, grainy/starred background that frames it in the image.
- **Layout regions:**
  - A horizontal two-column card with rounded corners: an illustration panel on the left (roughly two-fifths of the width) and the permission content on the right (roughly three-fifths).
  - Right column, top to bottom: title row with a close "✕" at the top-right; explanatory paragraph; a bordered permissions group card; a footer row with two buttons right-aligned.
- **Key components:**
  - Illustration panel: a vertical blue-to-pale gradient (blue at the top fading to near-white at the bottom) with a centred 3D-style icon cluster — a blue folder at the left, a white presentation easel/board in the centre showing an orange pie chart and orange list lines, and a tilted purple calculator at the right.
  - Title: "Do more with Work in the cloud" in black, bold, at the top of the right column; a black "✕" close icon at the title row's right end.
  - Body text: "Enable these permissions to help Work in the cloud research information and complete tasks. You can change them anytime."
  - Permissions group: a white rounded rectangle with a hairline border. Its header row reads "Let agents use cloud computers" with a circled "ⓘ" info icon, and beneath it smaller grey text "Applies to Work in the cloud, dots, and team tasks."
  - Three indented sub-rows, connected to the header by thin grey branch/tree lines at the left: "Use a browser" with a circled "ⓘ"; "Allow network access" with a circled "ⓘ"; "Allow computer use" with a circled "ⓘ". Each row has a toggle switch right-aligned.
  - Toggles: all three are on — blue track with the white knob at the right.
  - Footer buttons: an outlined white pill "Continue without" and a solid black pill "Enable permissions", side by side at the bottom-right of the right column.
- **Visible states:** All three permissions currently switched on; the modal itself is awaiting a decision (close, "Continue without", or "Enable permissions"); no error, loading, or partial-selection state is shown.
- **Colors/spacing:** White right column; blue gradient, blue folder, orange chart, and purple calculator confined to the illustration panel; blue reserved for the on-state toggles; black reserved for the title text and the primary "Enable permissions" button; grey for secondary text, borders, branch lines, and info icons. Generous padding throughout the right column; the permissions group is inset within it; rows are evenly spaced with right-aligned toggles; large radii on the card, group box, toggles, and buttons.
- **Interactions implied:** Toggle each permission on/off independently ("Use a browser", "Allow network access", "Allow computer use"); open each circled "ⓘ" for an explanation; close via "✕"; proceed without enabling via "Continue without"; confirm via "Enable permissions". The body copy implies the choices remain changeable later.

---

## Build implications

- **Only images 8–9 show a real, complete app window** (the Windows app, dark and light). They are the authoritative shell reference for this set: Windows title bar with "Codex" branding at the left and minimise/maximise/close at the right; a dark-or-light sidebar occupying roughly a quarter of the width; a main pane with a thread header, a scrolling transcript, a change-summary card, a pinned composer, and a slim status footer beneath the composer. The wallpaper visible around the window is presentation background, not app UI.
- **Theme parity is exact, not approximate (images 8–9).** The two Windows images are pixel-for-pixel the same layout and content with different tokens: sidebar surface, main surface, text, muted command lines, card fills, composer fill/border, and header-pill borders all swap together, while semantic colours stay constant (blue links/status dot, green/red diff counts, pale/green "Awaiting approval" pill). Any implementation of this shell needs both token sets applied to the same component tree.
- **Sidebar content model (images 8–9, echoed in 4).** Top section: a sidebar-toggle icon, then "New thread" (pencil), "Automations" (clock), "Skills" (grid). Below: a recents list where each row carries a status glyph (spinner, sparkle, blue dot), a possibly truncated title, a relative time ("5m", "7m", "8m"), and occasionally a status pill ("Awaiting approval") plus a share/external icon. Then a "Threads" section with folder/project rows, one selected row with a "+1 -9" diff count and time, an "Add project" row, and "Settings" pinned to the sidebar bottom. Image 4's macOS sidebar is a different arrangement (icon rail + "Codex" workspace header, "New chat", a selected named chat, "Pinned", "Projects", "Recents", "Show more") — the two sidebar variants should not be conflated.
- **Thread header actions (images 8–9).** Title plus a grey project name and an overflow "…" menu at the left; at the right a play icon, outlined pill buttons "Open" (with editor icon and chevron), "Hand off", and "Commit" (with branch icon and chevron), followed by a panel icon, a "+889 -0" diff total, and a share icon. The header total (+889 -0) and the selected thread's sidebar count (+1 -9) are displayed as different figures in different places.
- **Transcript pattern (images 8–9).** Muted, truncated one-line command records ("Ran …") interleaved with full-weight assistant paragraphs, a centred "Worked for 6m 40s" divider on a hairline rule, and a closing outcome summary with inline blue file links. Command lines truncate at the pane's right edge rather than wrapping.
- **Change summary card (images 8–9).** A rounded card reading "1 file changed" with an "Undo" action at the right and a single file row "Views/MainPage.xaml +1 -9" (green/red counts). It sits between the transcript and the composer as the task's completion state.
- **Composer anatomy is consistent across the set, with several variants.** Always present: "+" attach at bottom-left, a placeholder or typed text area, model and effort dropdowns ("GPT-5.3-Codex"/"Extra High" in images 8–9; "GPT-5.4"/"Medium" in images 2, 3, 6, 7; "5.5 Extra High" and "Custom" in image 5; "Instant" in image 1), a microphone icon, and a circular up-arrow send button that is solid black when the composer has content (images 4, 5, 7) and muted grey when empty (images 2, 3, 6, 8, 9). Images 8–9 add a status footer under the composer ("Local", "Default permissions", "main" branch). Image 1 shows a segmented "Chat"/"Work" control above the composer with "Chat" selected.
- **Inline tokens inside the composer text (images 5, 7).** Typed prompts embed app mentions as icon-plus-coloured-text tokens within the sentence — plain coloured text in image 5 ("Documents" blue, "Linear" purple, "Slack" purple) and lavender pills with purple text in image 7 (Slack, Gmail, Google Calendar, Notion). Image 7 also shows the mid-typing state: an incomplete sentence with a visible caret and an already-active (black) send button.
- **Drag-and-drop file attach is a distinct, multi-state sequence (images 2, 3, 6).** Before the drop: the composer fills pale blue, the dragged filename shows as a blue chip inside it, a "Hold [Shift] to drop" tooltip follows the cursor, and a green circular "+" badge marks the drop point; the source Finder row is highlighted blue. After the drop (image 3): the composer returns to white, the file appears as a chip at the top of the composer, and the placeholder reads "Ask Codex anything, @ to add files, / for commands, $ for skills". A project pill (folder icon, project name, chevron) sits above the composer in all three, and a muted "+ Connect your favorite apps to Codex" row sits below it.
- **Chat surface with an assistant character (image 4).** A named assistant ("Alfred", yellow mascot avatar) in a conversation with a centred timestamp, yellow right-aligned user bubbles, light-grey assistant bubbles, and a task pill ("Fix chat scrolling" with spinner) representing a spawned Codex task. The phone mockup shows the same conversation (plus a greeting bubble, "Hey! What can I take off your plate?") in a single column with its own compact composer — desktop and mobile states are presented as continuations of one thread.
- **Permissions modal pattern (image 10).** A two-column dialog: illustration panel (blue gradient, folder/presentation-board/calculator cluster) beside a content column with title, close "✕", explanatory copy ("You can change them anytime"), a grouped permission card ("Let agents use cloud computers" with scope subtext "Applies to Work in the cloud, dots, and team tasks") containing three indented, branch-lined rows ("Use a browser", "Allow network access", "Allow computer use"), each with an info "ⓘ" and a toggle on (blue) at the right; footer actions are an outlined "Continue without" and a black primary "Enable permissions". The modal is shown isolated — no surrounding app chrome is visible.
- **Presentation vs. product.** Eight of the ten images (1, 2, 3, 4, 5, 6, 7, 10) are not app windows: cropped composers, a segmented control, a modal, and composites combining the app with a Finder window, a phone mockup, oversized poster cursors, green drag badges, and a desktop wallpaper. Two images (2 and 6) are near-identical drag frames differing mainly in file, project name, and Finder active/faded state; image 3 is the post-drop frame of the same sequence. The reusable product patterns underneath those presentation layers are: the composer and its controls, the project pill, inline mention tokens, the attach-chip state, the "Connect your favorite apps" row, the assistant chat with task pills, and the permissions modal with grouped toggles.
- **Visual system constants across the set.** White/near-black surfaces with hairline borders rather than shadows inside the app; black reserved for primary text and primary circular/pill actions (send, "Enable permissions"); blue reserved for selection, links, toggles, and status dots; green/red reserved for diff counts; orange reserved for "Full access"; yellow reserved for the assistant/user bubbles in image 4 and the approval pill is green in images 8–9. Large corner radii on composers, cards, pills, and bubbles throughout; oversized type appears only in the cropped poster frames (1, 5, 7), with normal dense type in the full Windows windows (8, 9).
