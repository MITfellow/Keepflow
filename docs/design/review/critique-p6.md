# P6 critique — Run Console, composer, Runs list

Date: 2026-12-08. Captures: `runs/` (console live mid-run, list).

## Verified live

- Composer → run starts → console streams steps (Planning collapsed to
  one line, active step expanded with ToolCallCard), elapsed + cost
  meters tick, status dot + label correct.
- Runs list: day-grouped with sticky headers, status dots, cost +
  duration tabular; seeded history statuses render (approval amber,
  failed red, stopped gray).

## Round 1 problems found and fixed

1. **Relative time read the future** ("in 1,108 seconds"): seeded runs
   use a fixed seed clock (09:00), so labels computed against the real
   clock could go negative. Fixed: near-future diffs clamp to "now" in
   `formatRelative` (also guards any real clock skew).

## Known limits

- History runs (seeded) have no recorded step stream; the console shows
  an honest summary block instead of fabricating steps. Live runs
  created in-session replay fully.
- PDF export opens the print dialog (browser-mock honest equivalent);
  Markdown downloads a real .md file.
