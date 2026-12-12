# Codex reference analysis — Part 1 (app screenshots)

Scope: 11 images viewed in `codex-ref/app/`. Description only; short functional
labels only. "App window" means a real application window is shown; marketing
posters are flagged.

## 1. amazon-bedrock-desktop-credential-options.webp — Provider credential form ("Set up …")

- **Type:** App window, presented over a blue/orange abstract desktop backdrop (backdrop is not UI).
- **Layout regions:** Single centered column inside a large white rounded window. No sidebar, no header bar content besides OS traffic-light dots top-left. Generous blank space above and below the form column.
- **Key components:** Partner logo row centered at top; title; muted status line indicating no credentials were found; a pill-shaped select ("sign-in method"); two labelled text inputs (profile, region) with a small helper/example line under the second; full-width pill primary button in a disabled grey state; muted text button ("Back") below.
- **Visible states:** Empty form; primary action disabled (grey) until valid input; informational warning/status line in muted grey.
- **Colors/spacing:** White surface, black primary text, mid-grey secondary/disabled text, light-grey hairline borders on inputs. Controls are fully pill-rounded (~half height radius), inputs have softer rounding. Very large internal padding; form column is roughly 40% of window width.
- **Interactions implied:** Change sign-in method via dropdown; type profile/region; helper text shows expected region format; "Continue" enables only when valid; "Back" returns to provider choice.

## 2. amazon-bedrock-desktop-provider-selection.webp — Provider selection ("Sign in another way")

- **Type:** App content cropped/full-bleed (no window chrome visible).
- **Layout regions:** Single centered column on a plain white field. No sidebar/header/panels.
- **Key components:** Single logo mark centered; title; two stacked full-width pill buttons — first solid near-black (primary), second white with hairline border (secondary) — each with a small provider glyph; muted "Back" text button below.
- **Visible states:** Choice list; primary vs secondary emphasis; no inputs, no errors.
- **Colors/spacing:** Black/white only. Vertical rhythm: logo → title → buttons with even gaps; column width consistent with image 1 so the two screens read as one flow.
- **Interactions implied:** Pick one provider to proceed to its credential step (image 1); "Back" exits the chooser.

## 3. app-codex-app-basic-dark.webp — Main shell, new-chat empty state (dark)

- **Type:** App window over a blue/purple abstract desktop backdrop.
- **Layout regions:** Left sidebar (~25% width, dark blue-grey, slightly translucent look) + main pane (near-black). Thin top region inside sidebar holds traffic lights, sidebar-toggle, back/forward arrows. Main pane has a slim top bar.
- **Key components:**
  - Sidebar: primary nav items with small line icons (New chat, Search, Plugins, Automations); "Pinned" section (4 rows, pin icon, right-aligned relative age); "Projects" section (filter + add icons at section right, project rows); "Chats" section (filter/compose icons, empty-state text "No chats"); "Settings" pinned to sidebar bottom.
  - Main top bar: screen title left ("New chat"); right side: icon dropdown, pill "Commit" dropdown, separator, diff summary (+green / −red numbers), panel toggle icon.
  - Main center: large centered prompt heading referencing the active project.
  - Composer card (dark grey, large rounding): placeholder text mentioning @-mentions for plugins/files; bottom row inside: add button, permissions dropdown (left), model dropdown, effort dropdown, mic icon, circular send button (muted/disabled look).
  - Under-composer strip: project dropdown, "Work locally" dropdown, branch dropdown.
  - Suggestion rows under composer: 3 single-line actions with icons, hairline dividers.
- **Visible states:** Empty conversation (no messages); empty "Chats" list; composer ready but send appears inactive; back/forward arrows dimmed.
- **Colors/spacing:** Dark surfaces with subtle sidebar/main contrast; white primary text, grey secondary; green/red reserved for diff counts. Consistent ~8px spacing rhythm; rows are dense in sidebar, airy in main.
- **Interactions implied:** Create/search chats; open plugins/automations; switch project; filter/add projects; select permissions, model, effort; attach via +/@; dictate; submit; commit via top-right control; toggle side panel.

## 4. app-codex-app-basic-light.webp — Main shell, new-chat empty state (light)

- **Type:** App window over the same blue/purple backdrop.
- **Layout regions/components/interactions:** Identical to image 3 in every region and control.
- **Visible states:** Same empty states as image 3.
- **Colors/spacing:** Theme inversion only — sidebar pale blue-white/translucent, main pure white, composer white with light border and soft shadow, under-composer strip light grey, text black/grey. Diff numbers keep green/red. Proves the shell is fully token-driven (same layout, swapped palette).
- **Interactions implied:** Same as image 3.

## 5. app-codex-automations-dark.webp — Automation create/edit card (dark)

- **Type:** Cropped app panel/modal on a black field (full window not shown).
- **Layout regions:** One rounded rectangular card. Header row, body text area, footer control row. No sidebar.
- **Key components:** Title left ("Daily bug scan" style label); top-right muted "Clear" text action + outlined pill "Use template"; multi-line prompt/instructions body (a task description plus a short bulleted rules block); footer left group: small icon dropdowns for project, schedule ("Daily at …"), model, and overflow "…"; footer right: muted "Cancel" + solid white pill "Create".
- **Visible states:** Editing/draft state; large empty area in the prompt body (editable region mostly blank below the entered text).
- **Colors/spacing:** Charcoal card (#~2a2a2a feel), white text, grey secondary. Card corners ~12–14px radius; footer items small and muted so the prompt text dominates.
- **Interactions implied:** Edit prompt; clear or load a template; change project/schedule/model; open overflow options; cancel or create the automation.

## 6. app-codex-automations-light.webp — Automation create/edit card (light)

- **Type/layout/components/interactions:** Identical to image 5.
- **Colors/spacing:** White card, black text, hairline borders; "Create" inverts to solid black with white text; "Use template" becomes white/outlined. Same footer grouping and spacing.

## 7. app-in-app-browser-dark.webp — Split chat + in-app browser (dark shell)

- **Type:** App window over blue/purple backdrop; two-pane workspace (no left nav sidebar in this view).
- **Layout regions:** Slim window top bar spanning full width (traffic lights, nav arrows, icons, session title + tag + overflow, panel icons at right). Below: left pane (~48%, black) = conversation; right pane (~52%) = browser. Right pane itself has a tab strip row and a browser toolbar row above the page content.
- **Key components:**
  - Left/conversation: right-aligned user message bubbles (dark grey) with a small page thumbnail and a "1 comment" pill; assistant prose block with a collapsible "Worked for …" header, inline file-reference chips (monospace, subtly boxed), a short numbered follow-up list; a "files changed" summary card (aggregate +/− counts in green/red, "Undo" action, two expandable per-file rows); an older user bubble; a floating circular scroll-down button; a collapsible "previous messages" row; composer at bottom (finding chip, placeholder, +, permissions-style dropdown, model/effort dropdowns, mic, send) with a "Work locally" dropdown beneath it.
  - Right/browser: tabs ("Summary", selected "Browser" pill, + new-tab), expand icon; toolbar with back/forward/reload, centered localhost URL, and a "Commenting" pill action at right; page content (light, independent of shell theme) showing two white cards — a pricing/plan card (plan name, price, feature bullets, dark "Select plan" button) and a usage bar-chart card (total badge, four coloured bars, dark tooltip floating above one bar).
- **Visible states:** Commenting mode active; chart tooltip visible on hover/selection; diff summary with undo; composer ready for follow-up; collapsed older messages.
- **Colors/spacing:** Shell near-black; browser page cream/off-white (web content does not follow shell theme). Chart bars use teal/rust/mustard; tooltip black with light text. Dense text column left, airy page right.
- **Interactions implied:** Toggle/resize split panes; navigate/reload in browser; switch tabs or open a new one; enter commenting mode and select a page element to comment on; read/expand diffs and undo; send follow-up instructions; hover chart bars for tooltips; expand the browser pane.

## 8. app-in-app-browser-light.webp — Split chat + in-app browser (light shell)

- **Type/layout/components/interactions:** Identical to image 7.
- **Visible states (difference worth noting):** The commented chart bar is shown with a blue outline and a small numbered blue marker — the selection/comment anchor state is clearer here than in the dark capture.
- **Colors/spacing:** Shell inverted to white (user bubbles light grey, composer white with border/shadow, send button solid black, browser toolbar white with a light-blue "Commenting" pill). Page content unchanged.

## 9. app-themes-side-by-side.webp — Appearance settings, four themes (composite)

- **Type:** **Composite marketing/compare image — four app windows in a 2×2 grid**, each on its own solid backdrop colour (dark slate, dark green, peach, muted plum). Not one simultaneous screen state.
- **Layout regions (per quadrant):** Left settings nav (~28%) + main settings pane with a centered, max-width column.
- **Key components:**
  - Settings nav: "Back to app" at top; items General, Appearance (selected/highlighted), Configuration, Personalization, MCP servers, Connections, Git, Environments, Worktrees, Archived threads — each with a small icon.
  - Main: "Appearance" heading; "Theme" section with Light / Dark / System segmented control; a side-by-side code-diff preview block (red-tinted left / green-tinted right lines, static placeholder values); preset row ("Import", "Copy theme", named-preset dropdown); then setting rows: Accent (colour swatch pill with hex text), Background, Foreground, UI font, Code font, "Translucent sidebar" toggle, "Contrast" slider with numeric value, "Use pointer cursors" toggle with helper text, "UI font size" numeric field with "px" suffix.
  - The four quadrants differ only in theme values: e.g. slate/teal with pale-green accent; near-black green with neon-green accent; white/orange; dark plum with pink accent. Accent colour propagates to selection highlight, slider, toggles and swatches.
- **Visible states:** Dark mode in three quadrants, light in one; toggles on/off vary; sliders at different values; system option present but unselected in captures.
- **Colors/spacing:** Demonstrates fully customisable palettes/fonts beyond light/dark. Setting rows are compact label-left/control-right rows with generous section spacing.
- **Interactions implied:** Switch Light/Dark/System; import/copy/export a theme; pick a preset; edit accent/background/foreground hex values; choose UI/code fonts; toggle translucent sidebar and pointer cursors; drag contrast slider; set base UI font size.

## 10. article-codex-app-seo.webp — App icon poster

- **Type:** **Non-app-window marketing/SEO artwork. Flagged.**
- **Layout:** Full-bleed abstract blue-to-violet blurred background; one centered white rounded-square app-icon tile containing a blue/purple blob glyph with terminal-prompt symbols. No text, no controls.
- **Colors/spacing:** Saturated blue/violet gradient field, white tile, centred with large negative space.
- **Interactions implied:** None.

## 11. article-codex-blog-seo.webp — Headline poster

- **Type:** **Non-app-window marketing/SEO artwork. Flagged.**
- **Layout:** Same blue/violet abstract background family; one centered two-line headline in large white sans-serif. No window, controls, or body copy.
- **Colors/spacing:** White display text on saturated blue/violet field; headline vertically centred with wide margins.
- **Interactions implied:** None.

## Build implications

- **Two-region shell first:** fixed left sidebar (primary nav, pinned items with relative ages, grouped lists, bottom-pinned Settings) + flexible main pane, with a slim top bar carrying title and contextual actions (incl. diff +/− counts). Sidebar groups need section-header actions (filter/add/compose icons) and explicit empty states ("No chats").
- **Token-driven theming:** light/dark/system plus user-customisable accent, background, foreground, contrast, translucent sidebar, UI/code fonts and base font size — all four quadrants of image 9 keep one layout. Ship semantic tokens, not per-component colours; green/red reserved for diff semantics.
- **Composer as a control cluster:** permissions selector, model selector, effort selector, attach/mention, mic, and send in one card, with a secondary strip below for context selectors (project, local/remote, branch). Send must have a clear disabled vs ready state.
- **Split-pane workspace:** support a resizable/expandable right pane hosting tabs (e.g. Summary/Browser) and a browser toolbar (back/forward/reload, URL, mode actions like Commenting). Embedded web content keeps its own light theme independent of shell theme.
- **Comment-on-preview pattern:** selecting an element in the embedded browser shows an outline + numbered marker and a comment count in the chat column; the assistant side must reference that selection. Tooltip/hover states on chart content are part of the preview surface.
- **Work-log presentation:** collapsible run duration, prose with inline file-reference chips, file-change summary card with per-file expanders and Undo, floating scroll-to-bottom, and collapsible history — all visible/auditable rather than hidden.
- **Modal card pattern for automations:** title + Clear/Template actions, large prompt area, footer with grouped small dropdowns (project, schedule, model, overflow) and Cancel/Create. Reuse for any scheduled/preset creation flow.
- **Onboarding flow pattern:** provider chooser (primary/secondary pill buttons, Back) → credential form (method select, labelled inputs, format helper, status line when nothing found, disabled-until-valid Continue). Keep the column narrow and centred; never show secrets back.
- **Settings structure:** dedicated settings window with left nav and Appearance as a first-class section containing theme mode, import/copy, preset picker, colour/font/contrast controls — plan token names to match these controls from the start.
- **Do not build from posters:** images 10–11 (and the abstract desktop backdrops behind images 1, 3, 4, 7, 8) are presentation artwork, not product UI — no shell layout, colours, or states should be derived from them.
