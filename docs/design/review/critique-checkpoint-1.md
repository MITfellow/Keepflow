# Checkpoint 1 critique — tokens, specimen, primitives, shell

Date: 2026-12-08. Screens: `/design` (specimen) and `/` (shell) at
390/768/1280/1536, light and dark (16 captures in `design/` + `shell/`).

## Round 1 problems (against brief §1–§2)

1. **Header collision at 390 (hierarchy):** on `/design` the theme
   `SegmentedControl` sits in the header trailing slot beside the Large
   Title — cramped, title competes with the control. Fix: move the theme
   control into the page body (own row under the intro); header keeps the
   profile avatar like every other screen.
2. **Orphaned button (rhythm):** the five large Button variants wrap at
   390 with "Remove" alone on line 2. Fix: two intentional rows — fills
   (primary, tonal, secondary), then text variants (plain, destructive).
3. **Invisible swatches (contrast):** `--bg`, `--surface`, `--text-3`
   swatches on white read as empty boxes (`border-line` too faint at
   specimen scale). Fix: specimen swatches use `border-line-strong`.
4. **Caption specimen dishonest (content):** the Caption sample text
   "SUCCESS RATE" is pre-uppercased in the string, hiding that the style
   itself is sentence case 12/500. Fix: sample in sentence case.
5. **AddButton states illegible in a row (reviewability):** provisioning
   and paused render ring-only, reading as stray icons among labeled
   pills. Fix: labeled cells under each specimen AddButton.
6. **Sheet unverified (coverage):** static captures can't judge the
   Sheet. Round 2 adds open-sheet captures at 390 and 1280.

## Passing checks (round 1)

- **Grayscale:** hierarchy and primary action survive — Large Titles are
  34px/700, primary pills are the darkest element per row.
- **Squint:** one focal point per viewport (title block, then content).
- **Color budget:** accent appears only on primary buttons, active nav,
  links, switch/slider/chip-selected states, focus — semantic colors are
  dots/text only. Multi-hue confined to avatar tints.
- **Type discipline:** ≤5 styles per screen region; two weights per
  component observed.
- **Shell:** tab bar (fill icon + accent label when active), 64px rail
  at 768, 240px sidebar at 1280 — all match §8.1/§8.2. No horizontal
  overflow at any width.
- **Dark:** surfaces step up (#000 → #1C1C1E → #2C2C2E), hairlines
  strengthen, no inverted-white blowouts.

## Round 2

Fixes applied for 1–5; sheet-open captures added (`sheet-open-390.png`,
`sheet-open-1280.png`). Verified in round-2 captures
(`design-390-light-round2.png`, `design-1280-dark-round2.png`): theme
control below the intro (no header collision), buttons in two intentional
rows (no orphan), swatches legible, AddButton cells labeled. Sheet: bottom
sheet with handle + sticky footer at 390; centered 560px dialog at 1280;
backdrop 40% black; focus lands on close (Radix default) — correct.

**Verdict:** Checkpoint 1 reached. Remaining known gaps, honestly listed:
Storybook install deferred (decision D-F7, disk); vaul drag gestures at P10
(D-F3); contrast test script at unit-suite time (R-190); Firefox/WebKit
downloads deferred (disk); mock data layer is P2 by design.
