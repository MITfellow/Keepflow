# Codex reference analysis — Part 4

Descriptive notes on 11 reference images from `codex-ref/app/`. Each entry records layout, components, visible state, colour/spacing treatment, and interactions implied by what is shown.

---

## 1. `gateways-desktop-model-providers.webp`

- **Screen name:** Model Providers & Gateways settings (desktop app settings page)
- **Image type:** Cropped app settings page. No OS window chrome, title bar, or sidebar is visible; the crop shows only the content area on a plain background.
- **Layout regions:** Top-left title block; a section row below it with a section label on the left and an **Add** button on the right; one existing provider row card beneath the label; an open dropdown/popover menu anchored to the right, overlapping the existing row.
- **Key components:**
  - Heading "Model Providers & Gateways" (large, dark, sans).
  - Subtitle "Connect ChatGPT to a model provider or gateway." followed by a blue "Learn more" link.
  - Section label "Provider & Gateway".
  - Black pill **Add** button, top-right of the section row.
  - Existing entry card: OpenAI knot logo (left), "OpenAI" (primary) and "Built-in provider" (muted secondary).
  - Popover menu (rounded rectangle, thin border, soft shadow) with four rows, each with a small brand/icon mark, a title, and a muted one-line description:
    - Amazon Bedrock Runtime — "Cross-region inference on AWS" (aws wordmark).
    - Amazon Bedrock Mantle — "Single-region inference on AWS" (aws wordmark).
    - Google Cloud — "Inference through your Google Cloud project" (multicolour G).
    - Gateway or custom provider — "OpenAI-compatible model endpoints" (gateway/network glyph).
- **Visible states:** Add menu in open state over the list; one built-in provider already configured; no selected/highlighted row visible in the menu; no error, loading, or empty state.
- **Colours/spacing:** White/very light grey background; near-black primary text; mid-grey secondary text; blue link accent; black button with white label. Generous vertical whitespace between title, subtitle, section label, and card. Card and menu use large corner radii (~16–20px) with hairline borders. Internal menu row spacing is even, with icon left, two-line text block right.
- **Interactions implied:** Clicking **Add** opens the provider-type menu; clicking a menu row would start adding that provider type; "Learn more" navigates to documentation; the existing OpenAI row reads as a non-removable built-in entry (no edit/remove affordance visible).

## 2. `gateways-runtime-dark.webp`

- **Screen name:** Option B: OAuth-based gateway authentication — flow diagram (dark theme)
- **Image type:** **Non-app-window.** Documentation/explainer diagram on a solid black canvas; no application window, controls, or chrome.
- **Layout regions:** Title block top-left; a horizontal three-node flow across the middle (left node, centre gateway node, right node); two labelled connector lines between left and centre; one labelled connector between centre and right; a red annotation line under the right half; a footnote sentence bottom-left.
- **Key components:**
  - Title "Option B: OAuth-based gateway authentication"; subtitle "Option B · native gateway OAuth cookie".
  - Left node card: cursor/pointer icon, "Codex", "ChatGPT sign-in + gateway auth".
  - Centre node card (taller): shield icon, "Enterprise gateway", three internal lines — "Validate gateway credential" (muted), "Remove gateway credential" (red), divider, "Forward ChatGPT identity" (blue).
  - Right node card: OpenAI knot icon, "ChatGPT Codex", "/models · /responses", "Workspace identity".
  - Connector labels: red pill "Gateway credential" on the upper (red) arrow; blue pill "ChatGPT identity" on the lower (blue) arrow; blue pill "Forward unchanged" on the arrow from gateway to ChatGPT Codex.
  - Red annotation text: "No gateway credential forwarded".
  - Footnote: "The gateway must remove its own credential before forwarding the request."
- **Visible states:** Static diagram; no interactive states. Colour coding distinguishes the gateway credential path (red, terminated at gateway) from the ChatGPT identity path (blue, forwarded).
- **Colours/spacing:** Black background; white headings; light grey body text inside cards; dark card fills with thin light-grey borders and ~10px radii; red and blue connector lines with matching filled label pills (dark red / dark blue fills). Wide horizontal spacing between the three nodes; arrows sit mid-height; annotation offset below the centre-right connector.
- **Interactions implied:** None in the image itself; it is a read-only explanation of credential handling between client, gateway, and service.

## 3. `gateways-runtime-header-light.webp`

- **Screen name:** Option A: Header-based gateway authentication — flow diagram (light theme)
- **Image type:** **Non-app-window.** Documentation/explainer diagram on a white canvas; no application window or controls.
- **Layout regions:** Title block top-left; a row of three faint zone labels across the upper middle ("Client machine · Codex process", "Customer network / VPC", "OpenAI network") aligned over the three nodes; horizontal three-node flow in the middle; red annotation under the right half; two footnote paragraphs bottom-left.
- **Key components:**
  - Title "Option A: Header-based gateway authentication"; subtitle "Option A · existing credential command + launch helper".
  - Left node card: cursor icon, "Codex", "ChatGPT sign-in + gateway auth".
  - Centre node card: shield icon, "Enterprise gateway", "Validate X-Gateway-Key" (muted), "Remove X-Gateway-Key" (red), divider, "Forward ChatGPT identity" (blue).
  - Right node card: OpenAI knot icon, "ChatGPT Codex", "/models · /responses", "Workspace identity".
  - Connector labels: pale red pill "Gateway key" on the upper red arrow; pale blue pill "ChatGPT identity" on the lower blue arrow; pale blue pill "Forward unchanged" on the gateway→service arrow.
  - Red annotation: "No gateway key forwarded".
  - Footnotes: "Remove X-Gateway-Key; forward ChatGPT Authorization and Account ID unchanged." and "Reuse the existing command and gateway key. Remove the old provider auth block. The helper runs once per launch. When the key expires, obtain a fresh key and relaunch."
- **Visible states:** Static diagram. Compared with the Option B images, this variant adds the three network-zone labels and the longer two-part footnote; the header name is the specific "X-Gateway-Key".
- **Colours/spacing:** White background; black title; dark grey body/footnote text; cards are white with thin dark borders and ~10px radii; red upper path, blue lower/forward path; very pale red/blue label pills with dark text. Zone labels are small, muted grey, widely spaced to sit over each node column.
- **Interactions implied:** None; read-only diagram. The footnotes describe a launch-helper behaviour (run-once-per-launch, relaunch on expiry) in prose only.

## 4. `gateways-runtime-light.webp`

- **Screen name:** Option B: OAuth-based gateway authentication — flow diagram (light theme)
- **Image type:** **Non-app-window.** Documentation/explainer diagram on a white canvas; no application window or controls.
- **Layout regions:** Identical structure to the dark Option B image and the light Option A image, minus zone labels: title top-left, three-node horizontal flow mid-page, red annotation under the right half, single footnote bottom-left.
- **Key components:** Same node set as image 2 — "Codex" (ChatGPT sign-in + gateway auth), "Enterprise gateway" (Validate gateway credential / Remove gateway credential in red / Forward ChatGPT identity in blue), "ChatGPT Codex" (/models · /responses, Workspace identity). Connector pills: "Gateway credential" (pale red), "ChatGPT identity" (pale blue), "Forward unchanged" (pale blue). Red annotation "No gateway credential forwarded". Footnote "The gateway must remove its own credential before forwarding the request."
- **Visible states:** Static diagram. This is the light counterpart of image 2; content wording matches the dark version exactly, unlike Option A (image 3) which uses "Gateway key"/"X-Gateway-Key" wording and zone labels.
- **Colours/spacing:** White background, black title, dark grey text, white cards with thin borders; pale red/blue pills; red and blue arrows. Same wide node spacing and mid-height arrows as the other two gateway diagrams.
- **Interactions implied:** None; read-only diagram.

## 5. `google-cloud-desktop-provider-selection.webp`

- **Screen name:** Sign in another way — provider selection (desktop sign-in window)
- **Image type:** App window. A centred white desktop window with macOS-style traffic-light controls (red, yellow, grey dots, top-left) floats over a blurred blue-and-orange abstract wallpaper background that fills the rest of the frame.
- **Layout regions:** Empty window chrome across the top; a single centred column in the middle third of the window: logo, heading, three full-width pill buttons stacked vertically, and a small text link below.
- **Key components:**
  - OpenAI knot logo (centred, above heading).
  - Heading "Sign in another way".
  - Primary pill button: black fill, white label with small knot icon — "OpenAI API Key".
  - Secondary pill button: white fill, hairline border, aws mark + "Use Amazon Bedrock".
  - Secondary pill button: white fill, hairline border, multicolour G + "Use Google Cloud".
  - Small muted text link "Back" centred under the buttons.
- **Visible states:** Button-choice state with no form fields; one option visually primary (black-filled) and two secondary (outlined); "Back" rendered as plain muted text rather than a button.
- **Colours/spacing:** Pure white window surface; black primary button; light grey button borders; black button label text; grey "Back" text. Background wallpaper is soft-focus cyan-blue (left/top) blending to orange (right/bottom). Window has large rounded corners (~16px) and a soft drop shadow. Buttons are tall pills (~48px) with even vertical gaps; content column is narrow relative to window width, leaving large empty margins on all sides.
- **Interactions implied:** Clicking a pill chooses that sign-in method and advances to its setup/auth screen; "Back" returns to the previous sign-in screen; traffic lights close/minimise/disable the window (OS-level).

## 6. `google-cloud-desktop-setup.webp`

- **Screen name:** Set up Google Cloud — credential form (desktop window)
- **Image type:** App window, same presentation as image 5: white rounded window with macOS traffic lights over the blurred blue/orange wallpaper.
- **Layout regions:** Centred column in the middle of the window: paired brand marks row, heading, three stacked labelled fields, helper text, full-width primary button, "Back" link. Large empty margins left/right and below.
- **Key components:**
  - Brand row: OpenAI knot logo, a dotted-grid glyph, multicolour Google "G".
  - Heading "Set up Google Cloud".
  - Field 1: label "Project ID", empty text input with blue focus outline and visible text caret.
  - Field 2: label "Location (optional)", text input with grey placeholder "global".
  - Field 3: label "Credential file (optional)", text input plus a small outlined pill button "Browse…" on its right.
  - Helper text (muted, two lines): "Enter the absolute path to a credential JSON file, or leave blank to use Application Default Credentials (ADC)".
  - Full-width pill button "Continue" in flat mid-grey (disabled appearance) with white label.
  - Muted text link "Back" centred below the button.
- **Visible states:** First field focused (blue border + caret); required field empty; optional fields empty with placeholder/default hint; Continue shown in disabled grey while the required field is empty.
- **Colours/spacing:** White surface; black heading/labels; light grey input borders and placeholder text; blue focus ring on the active input only; grey disabled button. Fields are tall rounded rectangles (~40px) with consistent vertical rhythm; labels sit directly above inputs; "Browse…" is narrower and shorter than the main button. Column width matches image 5's button column.
- **Interactions implied:** Typing in Project ID (focus already present); optionally editing Location; typing a path or clicking "Browse…" to attach a credential file; Continue becomes actionable once required input is present; "Back" returns to provider selection (image 5).

## 7. `integrations-github-example.png`

- **Screen name:** GitHub integration example — Codex connector bot replies in issue/PR threads (composite of two GitHub views)
- **Image type:** **Non-app-window (external product UI).** Two cropped GitHub thread views placed side by side; no OS window chrome. It documents the agent operating inside GitHub, not a Codex app screen.
- **Layout regions:** Left half: a code-diff snippet at top, then a comment thread. Right half: an issue header row at top, then a vertical comment/event timeline. A faint vertical divider separates the halves.
- **Key components:**
  - Left: green diff rows (line numbers 89–92, added comment lines in Python); comment by "xl-openai" (avatar, "2 hours ago") with "@codex can you help me understand why the original code has a bug?…" and an emoji-reaction button; reply by "chatgpt-codex-connector" (bot badge) titled "Why the old implementation was wrong" with inline code chips (`Terminal.flush_chunks`, `_next_start_line_no`), a code block with copy button, a file link `lib/termite/termite/terminal.py#L89-L103`, and a "A concrete example" subheading.
  - Right: purple "Closed" pill with check icon + issue title "Codex cannot read github issue #4062"; comment by "xl-openai" ("@codex could you respond with a warm message announcing that this feature is now available?") with reaction chips (smiling face, 1; eyes, 1) and a "Member" badge; bot reply by "chatgpt-codex-connector" with "Contributor" badge, labelled "with ChatGPT Codex Connector", including a "View task →" link and reaction button; system events: "xl-openai deleted a comment from chatgpt-codex-connector yesterday" and "xl-openai closed this as completed now" (purple check icon).
  - Per-comment overflow "…" menus (top-right of each comment).
- **Visible states:** Left thread mid-conversation (question → long bot answer); right issue in Closed state with a completed closure event; one bot comment shown as deleted (system event row retained); reactions present on the triggering comment.
- **Colours/spacing:** GitHub light theme: white background, light grey borders/dividers, pale green diff highlight, pale blue highlight on the @codex-mention comment, purple for closed/completed. Avatars ~32px circles left of each comment; comment cards have thin borders and small radii; code blocks use light grey fill with monospace text. Dense, document-like spacing with the left column's longer prose text.
- **Interactions implied:** Mentioning @codex in a comment triggers the bot; "View task →" links back to the Codex task; "…" menus offer comment actions; reaction buttons add emoji responses; the deleted-comment event implies moderation actions on bot output.

## 8. `integrations-linear-example.png`

- **Screen name:** Linear integration example — Codex agent activity in an issue (Linear UI crop)
- **Image type:** **Non-app-window (external product UI).** Cropped Linear issue Activity panel; no OS window chrome.
- **Layout regions:** Panel header row at top ("Activity" left; "Unsubscribe" and an orange "DK" avatar top-right); a vertical event/annotation feed below: a plain event line, one bordered agent card with two stacked entries, a composer row inside the card, and a final plain event line.
- **Key components:**
  - Event line: small orange "DK" avatar + "dkundel created the issue · 22h ago".
  - Agent card (bordered, rounded): header row with clock/history icon "Codex agent connected · 22h ago", right-aligned actions "Codex" (external-link icon) and "Activity" (filter icon) plus "…" menu.
  - Card body entry: clock icon + "Codex · 22h ago", heading "Summary", bullet "Added a Linear link under the Codex sidebar Integrations section pointing to `/codex/integrations/linear`." (path in a grey code chip), blue link "View task →".
  - Composer row at card bottom: orange "DK" avatar + placeholder input "Message Codex…" + paperclip (attach) icon + circular up-arrow send button.
  - Closing event line: yellow half-circle status icon + "Codex moved from Backlog to In Progress · 22h ago".
- **Visible states:** Agent connected and already acted (summary posted, issue status moved); composer empty and ready for a follow-up message; no loading or error state.
- **Colours/spacing:** Linear light theme: near-white background, light grey card border, dark text, muted grey timestamps/action labels, blue "View task" link. Compact vertical rhythm; card rows separated by hairlines; small (~14–16px) icons; composer input is borderless within the card footer.
- **Interactions implied:** "View task →" opens the linked Codex task; "Message Codex…" + send button posts a follow-up instruction in-thread; paperclip attaches a file; "Codex"/"Activity"/"…" header actions jump to the task, filter activity, or open more actions; "Unsubscribe" stops issue notifications.

## 9. `integrations-slack-example.png`

- **Screen name:** Slack integration example — @Codex mention and bot summary reply in a thread (Slack UI crop)
- **Image type:** **Non-app-window (external product UI).** Cropped Slack message thread; no OS window chrome.
- **Layout regions:** Single vertical message column: opening message with attached log/code block; a "33 replies" divider; two human replies; the bot's reply at the bottom with summary and testing sections and a "View task" link. No visible channel sidebar or input box (cropped out).
- **Key components:**
  - Message 1: avatar + "Greg Brockman · Today at 12:31", text with inline code chip `combo_raise_all_timeouts=True`, and a grey monospace block showing a "still waiting for …run_rpc.py:67" log line.
  - Divider: muted "33 replies" with a horizontal rule.
  - Message 2: avatar + "Han Lu · Today at 12:34", reply text with code chip `:strawberry.presets.combo:RAISE_ALL_TIMEOUTS`.
  - Message 3: avatar + "Steve Lee · Today at 12:34", text "i think we need to update the presets with new timeouts too", then a highlighted "@Codex" mention (pale blue) + "can you take a look?", followed by reaction pills (thumbs-up "1", add-reaction smiley).
  - Message 4 (bot): terminal-style "›_" avatar in a circle, "Codex" + grey "APP" badge + "Today at 12:39", italic "Summary" heading with two bullets (code chip inline), italic "Testing" heading with a bullet containing a green check/✅ icon and code chip "SKIP_TOR…", blue "See more" link, divider, italic blue "View task" link.
- **Visible states:** Threaded conversation in progress (33 replies); bot reply completed with structured Summary/Testing sections; truncated content ("SKIP_TOR…", "See more") indicating collapsed detail; reactions attached to the mention message.
- **Colours/spacing:** Slack light theme: white background, dark near-black text, muted grey timestamps, pale grey code/log blocks with thin borders, light blue mention highlight, blue links. Avatars are rounded squares (~40px) left-aligned with name/timestamp on one line; generous line spacing within messages; code chips are small pale-grey rounded rectangles with red/dark monospace text.
- **Interactions implied:** "@Codex" mention in-thread dispatches the task; "See more" expands the truncated testing detail; "View task" links to the Codex task; reaction buttons add emoji; clicking the APP badge identifies the bot integration.

## 10. `persistent-mode-comparison-poster.webp`

- **Screen name:** Persistent vs Ultra mode comparison — generated-page quality poster
- **Image type:** **Non-app-window.** Side-by-side marketing/comparison poster showing two generated web pages (the pages themselves, not an app window). No OS chrome, controls, or app UI shell.
- **Layout regions:** Two equal columns split by a thin vertical rule. Each column: a header band at top (mode name + creation-time estimate), then a dark editorial page mock below.
- **Key components:**
  - Left column header: bold white "Persistent", muted subheading "About 25 min to create".
  - Right column header: bold white "Ultra", muted subheading "About 7 min to create".
  - Left page mock: dark navy/black background; small cyan tracked label "— NAVIER-STOKES / A VISUAL PROOF SKETCH" top-left; large serif headline "Infinite speed," (gold) / "finite energy." (white); small deck "Inside OpenAI's forced blowup construction"; right-side abstract cyan wireframe vortex graphic with a gold ellipse "measuring ring" annotation and leader line.
  - Right page mock: same dark background; top row with gold dash + "01 / THE MISSING ARROW" left and pagination dashes right; cyan label "NAVIER-STOKES / A VISUAL PROOF SKETCH"; serif headline "The shrinking" (white) / "vortex" (cyan, italic); a timeline scrubber labelled "TIME t = 0.844" with a cyan track, handle, and 0/1 endpoints bottom-left; right-side concentric cyan spiral/particle vortex graphic.
- **Visible states:** Static comparison of two finished page outputs; no app states (no loading/disabled/error). Differences are in page design/complexity and the stated creation time (25 min vs 7 min).
- **Colours/spacing:** Near-black navy backgrounds; white/grey header text; gold and cyan accents inside the page mocks; serif display type for headlines contrasting with small sans tracked labels. Each column's header band is separated from the page mock by spacing; page content is left-weighted with graphics right-weighted.
- **Interactions implied:** None within the image; it presents an outcome comparison (mode → time → result quality) rather than a control surface. The scrubber graphic inside the right page mock implies that page's own interactivity, but that is content of the generated page, not of the poster.

## 11. `persistent-mode-page-comments-poster.webp`

- **Screen name:** In-page comments during generation — "Export your data" poster
- **Image type:** **Non-app-window.** Marketing/poster mock of a generated page with a floating comment thread; no OS window chrome and no app shell/sidebar.
- **Layout regions:** Page headline and sentence at top-left; a pill status badge top-right; a large floating comment card centred below, overlapping the page content area; plain white background around the composition.
- **Key components:**
  - Heading "Export your data" (large, bold, near-black sans).
  - Sentence "You can download your data as CSV or JSON." with the phrase "as CSV or JSON" highlighted in pale yellow with a gold underline.
  - Pill badge (top-right): infinity glyph + "Resting" in grey, white fill, thin border, soft shadow.
  - Comment card (white, large radius, hairline border, soft shadow):
    - Row 1: blue person avatar (pale blue circle), bold "You" + muted "just now", right-aligned "…" menu and a check mark (✓).
    - Indented user text "Which formats? Can you list them here?" with a vertical connector line linking the two messages.
    - Row 2: OpenAI knot avatar, bold "ChatGPT" + muted "just now", text "CSV and JSON. I added both to the page."
    - Composer row: blue person avatar, pill input with grey placeholder "Reply…", and a filled grey circular send button with an up-arrow.
- **Visible states:** Comment thread resolved/completed (check mark shown; reply already posted); generation resting/idle ("Resting" badge) rather than actively working; composer empty with send button in muted/disabled grey; highlighted page text suggesting it is the anchor the comment refers to.
- **Colours/spacing:** White page background; near-black text; muted grey timestamps/placeholder; pale yellow highlight with gold underline on the anchored phrase; soft shadows under the card and badge. The comment card is wide with generous internal padding; avatar-name-timestamp rows have even spacing; the composer pill spans most of the card width.
- **Interactions implied:** Clicking the highlighted text (or its location) opens/anchors the comment thread; typing in "Reply…" and pressing the up-arrow send button posts a follow-up; "…" offers comment actions; the check mark indicates the comment/change is applied; the "Resting" pill indicates the agent is idle and available for new instructions.

---

## Build implications

- Settings and sign-in flows in this set use a minimal centred-column pattern on plain white: large title, muted subtitle, then one primary control — black pill for the main action, white outlined pills for alternatives (images 1, 5, 6). A build following this reference needs pill buttons with strong radius, hairline borders on secondary buttons, and a single filled primary per screen.
- Provider selection is presented in two places with consistent entry labelling: a settings "Add" popover listing provider types with icon + title + one-line description (image 1), and a sign-in provider chooser with the same providers as full-width buttons (image 5). Both imply a provider-type registry (OpenAI built-in, Amazon Bedrock variants, Google Cloud, gateway/custom) driving menu rows and chooser buttons.
- The Google Cloud setup form (image 6) shows the expected field pattern: labelled inputs, optional fields marked in the label, placeholder used as the default hint ("global"), a help line under the credential field explaining the blank/ADC fallback, a file-picker adjunct button ("Browse…"), and a disabled-until-valid Continue button. No inline error state is shown in this reference.
- Gateway authentication is documented, not surfaced as UI, in three diagrams (images 2, 3, 4): a client → enterprise gateway → service flow where the gateway validates and strips its own credential/key and forwards ChatGPT identity unchanged. Two variants exist — header-based (X-Gateway-Key via credential command + launch helper, run once per launch, relaunch on expiry) and OAuth-cookie-based — and the diagrams are the only reference for either behaviour.
- Integrations are shown entirely inside host products (GitHub, Linear, Slack — images 7, 8, 9), not as Codex screens: the agent appears as a bot/app participant triggered by @-mention, posts structured results (explanation, Summary, Testing) in-thread, links back via "View task", accepts follow-up messages in a composer (Linear), moves host-side state (issue closed/completed, Backlog → In Progress), and its comments can be reacted to or deleted by humans.
- Persistent-mode references (images 10, 11) are outcome posters, not app screens: image 10 ties mode choice to generation time and page quality; image 11 shows comments anchored to page content with a resolved state (check mark), a reply composer, and an idle/"Resting" status pill. Building to these would require an in-page comment layer concept and a visible agent status indicator, neither of which appears as an app-window UI in this set.
- Eight of the eleven images are non-app-window material (three gateway diagrams, three host-product integration crops, two persistent-mode posters), so most of this set defines behaviour and presentation inside other surfaces rather than windows of the app itself.
