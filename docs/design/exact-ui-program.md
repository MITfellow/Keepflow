# Exact-UI program — 30 agents, five waves

- **Status:** active. Wave 0 (Home) shipped in `f473be9`; Wave 1 runs now.
- **Owner instruction:** every page must match the Codex reference UI, built end to end — UI, frontend behaviour, motion, colour, lines, brightness, states.
- **Design authority:** `docs/design/codex-home-spec.md`, `docs/design/desktop-ui-spec.md`, `docs/design/desktop-interactions.md`, and the reference captures under `%TEMP%\opencode\codex-ref\app\`.
- **Baseline evidence (before):** `%TEMP%\opencode\ourapp-ref\pages-before\` — 24 captured states plus `results.json`.

## 1. What "exact" means here

1. The shell, spacing, type scale, surfaces, borders, radii, icon weight, and colour/brightness follow the reference captures and the written specs above.
2. Every visible control is real and works. No dead pills, fake model names, fake schedules, fake counts, or sample rows shipped as product data.
3. Where the reference has a feature AgentStore does not have (in-app browser, cloud computer, provider marketplace, model picker, mic), we do **not** fake the page. We borrow its visual language only where a real equivalent exists (for example the permissions modal informs our approval card).
4. Paired-only content is styled from its real markup and verified when a real state is reachable. Unreachable states are reported as unverified, never mocked into screenshots as if real.
5. The Home mapping stays: `Search` opens Threads search, `Plugins` opens Agents, `Automations` opens Tasks, Settings is pinned. These are real destinations, not the Codex features by the same name.
6. A11y floor: one `h1` per view, labelled controls, visible focus, AA contrast, no colour-only meaning, 44 px touch targets at 375 px (dense 30–36 px pointer controls allowed on desktop per the Home precedent), no horizontal overflow, reduced motion respected.
7. Motion explains a change (drawer, panel, card, tab) and stays under 300 ms. No decorative animation.

## 2. Reference → surface map

| Reference capture | Our real surface | Notes |
|---|---|---|
| `app-codex-app-basic-{light,dark}.webp` | Home / Chat empty | Shipped in Wave 0 |
| `app-codex-automations-{light,dark}.webp` | Tasks tab (nav label "Automations") | One-shot tasks; no scheduler |
| `plugins-directory.webp`, `article-plugin-directory.webp` | Agents tab (nav label "Plugins") | Real catalog + local agents; unpaired state |
| `app-themes-side-by-side.webp`, `windows-codex-windows-{light,dark}.webp` | Settings appearance + Windows frame | Tokens and brightness |
| `work-cloud-computer-permissions.webp`, `cloud-browser-website-permissions.webp` | Approval cards | Scope language, deny-first hierarchy |
| `product-ide-review.webp`, `product-built-engineering-review.webp`, `changelog-update-prs.png` | Changes panel | File rows, hunks, +/- stats |
| `product-chatgpt-sidebar.webp` | Sidebar/Threads | Row density, search, truncation |
| `product-cloud-work-location-menu.webp` | Project/locality strip | Real project only |
| `app-in-app-browser-*.webp`, `cloud-browser-browser-data.webp`, `gates-*`, `amazon-*`, `google-cloud-*` | **Not built** | No backend; visual-language reference only |

## 3. File ownership

Each agent edits only its listed files. `ui.ts`, `server.ts`, tests, `package.json`, and the lockfile are coordinator-owned in Waves 1–4. Fragment CSS is spliced globally, so an agent can style real `ui.ts` markup from its own fragment without editing `ui.ts`.

| Surface | Owner files |
|---|---|
| Threads list/search | `threads-search.ts` |
| Thread transcript | `transcript.ts` |
| Settings | `settings.ts` |
| Tasks page | `tasks-activity.ts` |
| Agents page | `agents-view.ts` |
| Changes | `diffs.ts` |
| Approvals | `approvals.ts` |
| Keyboard help | `keyboard.ts` |
| Header | `header-pickers.ts`, `home-thread-header.ts` |
| Composer | `composer.ts`, `home-composer-shell.ts` |
| Token panel | `home-token-panel.ts` |
| Empty/error presets | `empty-states.ts` |
| Sidebar | `sidebar-threads.ts`, `home-sidebar-nav.ts` |
| Palette | `home-dark-palette.ts`, `home-light-palette.ts` |
| Motion | `home-reduced-motion.ts` |
| Responsive | `home-responsive.ts` |
| Focus | `home-focus-visible.ts` |

## 4. Agent contract

Every build agent:

1. Reads `AGENTS.md`, `docs/FABLE.md`, this file, the cited spec sections, the reference images, its whole fragment, and the real `ui.ts` markup/handlers it styles (read-only).
2. Audits the current state first: what is real, what is fake, what is unreachable. Removes fake affordances rather than styling them.
3. Implements the smallest complete visual/behaviour slice in its owned files. Preserves IDs, handlers, events, and copy contracts. All dynamic text stays `textContent`/escaped.
4. Fragment JS lives inside template strings: no backticks, `${}`, or backslashes inside the embedded JS. Validate with `new Function(APP_JS)` when touching JS.
5. Runs `pnpm --filter @agentstore/local-core typecheck`. Does not edit tests. If a test encodes superseded visuals, report it to the coordinator.
6. Verifies on an isolated source server (recipe below) with real local data, captures 1280 light/dark and 375, checks overflow/focus/target sizes, and states exactly which states were unreachable.
7. Does not build `dist`, restart the shared 4317 core, commit, or edit `PROGRESS.md`.
8. Reports: files changed; what was verified (with paths); unreachable states; any coordinator splice/markup need; any behaviour removed as fake.

### Isolated verification recipe

Use a unique port and temp data/home. Ports are assigned per agent (4401–4406 in Wave 1).

```powershell
$port = "4401"
$data = "C:\Users\DELL\AppData\Local\Temp\opencode\w1-<name>-data"
$home = "C:\Users\DELL\AppData\Local\Temp\opencode\w1-<name>-home"
New-Item -ItemType Directory -Force -Path $data,$home | Out-Null
$env:LOCAL_CORE_PORT = $port
$env:LOCAL_CORE_DATA_DIR = $data
$env:AGENTSTORE_HOME = $home
$p = Start-Process -FilePath "node" `
  -ArgumentList "node_modules/.pnpm/tsx@4.23.15/node_modules/tsx/dist/cli.mjs","services/local-core/src/index.ts" `
  -WorkingDirectory "C:\Users\DELL\Desktop\AgentStore" -PassThru -WindowStyle Hidden `
  -RedirectStandardOutput "$data\run.log" -RedirectStandardError "$data\run.err.log"
Start-Sleep -Seconds 4
# Token is created at $data\core-token.txt. Inject it into sessionStorage in Playwright.
# Never print the token, never commit it, never leave the server running.
# Stop-Process -Id $p.Id -Force when finished.
```

- Playwright import: `file:///C:/Users/DELL/Desktop/AgentStore/node_modules/.pnpm/playwright@1.65.2/node_modules/playwright/index.mjs`.
- The page requires header `x-agentstore-core-token` on `/v1/*`; the shell reads `sessionStorage["agentstore-core-token"]`.
- Threads agent: copy the real sessions so rows are real:
  `Copy-Item "$env:USERPROFILE\.agentstore\sessions" "$home\sessions" -Recurse`.
- Theme: `POST /v1/settings` with `{theme:"light"|"dark"}`, headers `x-agentstore-core`, `x-agentstore-core-token`, then reload. This writes only to the temp data dir.
- Screenshots go under `%TEMP%\opencode\ourapp-ref\w1\<agent>\`.

## 5. The 30 work packages

### Wave 1 — page foundations (6 agents, parallel)

| # | Feature | Owner files | Acceptance |
|---|---|---|---|
| 1 | Threads page: search, real session rows, empty/no-results/error, Resume | `threads-search.ts` | Matches reference list density; search actually filters; row title/date/action hierarchy; no fake search if it does not work; keyboard + 375 px |
| 2 | Settings page: appearance, connection, device, keyboard groups; remove duplicate blocks | `settings.ts` | Compact Codex-settings rhythm; live theme control; honest unpaired copy; no duplicated facts; all real handlers preserved |
| 3 | Tasks page: new-task form + recent tasks + honest empty/running states | `tasks-activity.ts` | Automations reference hierarchy; real form styled; status chips; approval-blocked explanation; no fake schedules |
| 4 | Agents page: directory grid/list, unpaired state, default agent panel | `agents-view.ts` | Plugins-directory language; real catalog/local rows; install/start states; unpaired copy honest; no fake plugin rows |
| 5 | Changes panel: empty state, file rows, hunks, +/- stats, Undo | `diffs.ts` | Reference review language; real journal data only; readable monospace; collapsed long files; no invented diff |
| 6 | Approvals + keyboard: card anatomy, deny-first, resolved states, shortcut sheet | `approvals.ts`, `keyboard.ts` | Plain-language scope; risk/expiry; keyboard map; focus starts on deny; no phantom card when empty |

### Wave 2 — chat surfaces (6 agents)

| # | Feature | Owner files | Acceptance |
|---|---|---|---|
| 7 | Active-thread header: title, real diffstat, Changes, Stop/Undo/Close states | `header-pickers.ts`, `home-thread-header.ts` | Only real actions; busy/idle visibility; no Commit/model fakes; truncation |
| 8 | Composer active: busy/stop, attachments, mentions, counter, preserved draft | `composer.ts`, `home-composer-shell.ts` | Reference composer anatomy; send/stop truth; attach disabled with reason; 375 px |
| 9 | Transcript messages: roles, prose, tool lines, code, worked-for divider, latest pill | `transcript.ts` | Calm hierarchy; wrap at 200%; collapse long output; focus never moves |
| 10 | Token/pairing panel: unauthenticated prompt, error, never echoes token | `home-token-panel.ts` | Compact reference-style panel; does not push composer off 375 px; no token persistence |
| 11 | Empty/loading/error/offline presets across surfaces | `empty-states.ts` | One visual language; actionable copy; retry only where real |
| 12 | Sidebar states: projects/chats collapse, active row, long titles, 375 drawer | `sidebar-threads.ts`, `home-sidebar-nav.ts` | No fake rows/counts; keyboard and focus return; 44 px targets at 375 |

### Wave 3 — deep states (6 agents)

| # | Feature | Owner files | Acceptance |
|---|---|---|---|
| 13 | Agents catalog detail: versions, permissions, install/remove, policy errors | `agents-view.ts` | Real version/install state; denied/empty/error distinct; no cross-tenant data |
| 14 | Tasks run view: streaming output, stop, approval-blocked, truncation | `tasks-activity.ts` | Live status; single announcer; long output collapse; honest blocked copy |
| 15 | Changes deep: collapsed files, binary/deleted, conflict/undo, loading/error | `diffs.ts` | Real journal only; safe paths; +/- colour plus words; no fake undo |
| 16 | Approvals deep: queue, resolved, denied, expired, edit-scope | `approvals.ts` | Deny-first; all buttons disable in flight; card never silently vanishes |
| 17 | Settings deep: theme persistence, connection errors, revoked/killed policy | `settings.ts` | Every fact has a source; no fake remedy; token safety |
| 18 | Threads deep: no-results, long lists, archived, resume failure | `threads-search.ts` | Search/filter truth; preserved query; retry; safe long text |

### Wave 4 — verification (6 agents; fix only P0/P1 in owned page fragments)

| # | Scope | Evidence |
|---|---|---|
| 19 | Home + frame | 375/768/1280 light/dark, one h1, overflow, focus, measured tokens |
| 20 | Threads | populated/empty/no-results/error, search, keyboard |
| 21 | Agents | unpaired/default panel, catalog CSS harness only if real markup, install states |
| 22 | Tasks | idle/running/blocked/empty, form validation, 375 |
| 23 | Settings | all groups, light/dark, connection states, no duplicate facts |
| 24 | Changes + Approvals + Keyboard | empty + real journal if reachable + card states + shortcut sheet |

Each verification agent writes `docs/design/verification/w4-<scope>.md` with viewport, state, screenshot path, measured values, and pass/fail. It does not weaken tests or fake data.

### Wave 5 — cross-cutting (6 agents)

| # | Feature | Owner files | Acceptance |
|---|---|---|---|
| 25 | Palette, brightness, contrast | `home-dark-palette.ts`, `home-light-palette.ts` | WCAG AA text, 3:1 controls, semantic colours stable, no washed greys |
| 26 | Motion + reduced motion | `home-reduced-motion.ts` (+ report other needs) | Only explanatory motion, <300 ms, no layout shift, disabled under reduced motion |
| 27 | Responsive 375/768/1280 | `home-responsive.ts` | No horizontal scroll; correct stacking; 44 px targets; drawer |
| 28 | Type, lines, spacing rhythm | new `home-typography.ts` (coordinator splices) | One scale, consistent hairlines/radii, <80ch prose, no ad-hoc sizes |
| 29 | Focus, labels, targets, screen-reader semantics | `home-focus-visible.ts` | Visible focus everywhere; labels; no colour-only state; keyboard-only pass |
| 30 | Final regression + integration review | read-only + report | typecheck, full local-core suite, build, 30-page screenshot matrix, diff review |

## 6. Integration gates

After each wave the coordinator:

1. Reviews the full diff (no scope creep, no secrets, no fake data).
2. Runs `pnpm --filter @agentstore/local-core typecheck` and the full suite; then the build.
3. Applies any `ui.ts`-level splice/markup needs the agents reported.
4. Captures the wave's page matrix at 375/768/1280, light and dark.
5. Runs the security/reviewer subagent on any non-trivial diff.
6. Commits one coherent slice per page group; updates `PROGRESS.md`.

Wave 1 is not complete until all six pages have real before/after captures, the suite is green, and the remaining paired-state gaps are written down.

## 7. Known limits (never papered over)

- Paired catalog, real task runs, real approvals, and real diffs are not reachable in the current unpaired environment without the local dev escape (`LOCAL_CORE_ALLOW_UNPAIRED_TASKS=1`) or real device pairing. Styling is built from real markup; visual verification of those states is deferred and labelled.
- The in-app browser, cloud computer, provider marketplace, model picker, voice, scheduler, and commit flow have no backend here and are explicitly out of scope.
- The 30 agents run in waves to avoid write conflicts. Parallel agents own disjoint fragment files; `ui.ts` stays coordinator-owned until Wave 5 integration.
