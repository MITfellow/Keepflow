# P4 critique — Agent detail, Try-It, InstallSheet, sub-pages

Date: 2026-12-08. Captures: `agent-detail/` (390 top, 390 Try-It live,
1280 top; InstallSheet verified in the Try-It capture round).

## Round 1 problems found and fixed

1. **Duplicate agent name:** shell PageHeader Large Title repeated the
   band h1. Fixed: `hideExpandedTitle` on detail pages — the header shows
   the name only in its collapsed state (§8.5 pattern).
2. **Redundant trial line:** micro-label and footnote both stated trial
   counts. Fixed: footnote carries price only.
3. **Compact bar duplicated the collapsed title.** Fixed: compact bar is
   avatar + AddButton only; the header title owns the name.

## Passing

- Try-It live: sandbox banner, streaming steps with ToolCallCard,
  trial counter decrements (7→6), compact timeline matches Run Console
  design language.
- InstallSheet (captured mid-flow): summary sentence, grouped
  permissions with risk dots, spend slider, Your-data group — trust
  moment reads calm and scannable.
- StatsStrip: sample sizes shown (n=944), autonomy segments legible,
  no invented metrics when data is thin ("Not enough runs yet").
- Preview frames render as crisp React scenes at both shapes.

## Known limits

- Sample-run viewer uses a folded success script (read-only) — real
  per-run scripts arrive with P6 run history links.
- Pricing plan cards derive from the agent's own pricing model; the
  generic AgentStore plan ladder lives on the Plus page (P9).
