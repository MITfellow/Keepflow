# P7 critique — Search, Charts, Leaderboards, Publisher, Compare

Date: 2026-12-08. Captures: `search/`, `charts/`, `compare/` (390).

## Round 1 problems found and fixed

1. **Row text starvation at 390:** usage-priced agents carried their full
   price string inside the AddButton ("From $0.06 per task"), leaving
   ~50px for name/tagline in ranked/search rows. Fixed: usage idle label
   is "Hire" (price already lives in the meta line and detail page).
2. **Hook-in-loop in CompareTable** (rules-of-hooks violation): replaced
   with `useQueries`. Also wired Compare header AddButtons to real
   navigation instead of no-ops.

## Passing

- Search results: segmented type control, filters sheet with live
  result count, sort, preview-frame strips under each agent row,
  honest empty state with Clear-filters action.
- Search idle: recents with remove/clear, numbered trending, try-asking
  rows; Cancel slides in on focus; previous results persist while typing.
- Compare: sticky first column, horizontal scroll with peek, best-value
  marked by weight + check (never color), permission check/dash + risk dots.
- Charts/leaderboards: rank numerals tabular, delta in neutral ink,
  methodology panel always visible beside the ranking.

## Known limits

- Leaderboard deltas are seeded pseudo-history (mock layer); the real
  backend computes them from logged outcomes.
- Search filters apply to the mock catalog via API params; production
  search (fts+vector) is a backend milestone.
