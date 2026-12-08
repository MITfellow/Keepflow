# P5 critique — Tools, connect flow, Configure

Date: 2026-12-08. Captures: `tools/`, `configure/` (390).

## Verified

- Tools list: segmented type filter, rows with Connect pills; detail
  page with scopes/setup/agents-using ships in the same commit.
- Configure: instructions counter, knowledge dropzone, schedule
  segmented + plain summary, sticky save bar (dirty-only), danger zone.
- ConnectSheet: consent → authorizing → success check-draw (§7.4)
  follows the §9.4 three-step spec.

## Round 1 issue (process, fixed)

- Screenshot round hit a stale server (P4 build still bound to :3100)
  showing a crash/404 that did not exist in current code. Lesson
  recorded: always kill node by command-line match before restarting;
  verify served build via DOM probe before judging screenshots.

## Known limits

- Tool detail omits a reviews section (no tool-review data in mock);
  omitted rather than faked with an empty box.
- Configure save persists via mock PATCH (localStorage-backed);
  file uploads simulate progress locally (mock layer only).
