# AgentStore brand assets

Original flat marks for AgentStore. No third-party logos, no emoji, no
gradients, no raster downloads. These files are **design assets only** —
nothing here is wired into `apps/web`, `apps/desktop`, or any build yet.
Wiring is listed at the bottom for the coordinator to do separately.

## Files

| File | What |
|---|---|
| `app-icon.svg` | App icon, square `512` viewBox |
| `icons/chat.svg` | Chat bubble |
| `icons/new-thread.svg` | Speech bubble with plus |
| `icons/thread-list.svg` | Bulleted thread rows |
| `icons/agent.svg` | Node-person (agent as routed node) |
| `icons/shield-check.svg` | Shield with check |
| `icons/file-diff.svg` | Document with folded corner, plus/minus diff marks |
| `icons/play.svg` | Play triangle |
| `icons/stop.svg` | Rounded stop square |
| `icons/send.svg` | Arrow-up in circle |
| `icons/paperclip.svg` | Paperclip |
| `icons/search.svg` | Magnifier |
| `icons/settings.svg` | Gear ring with spokes |
| `icons/clock.svg` | Clock face with hands |
| `icons/zap.svg` | Lightning bolt |
| `icons/folder.svg` | Folder with tab |
| `icons/check.svg` | Check |
| `icons/x.svg` | Close (x) |
| `icons/chevron-right.svg` | Chevron right |
| `icons/ellipsis.svg` | Three-dot more-options |
| `icons/dot.svg` | Single dot |
| `sprite.svg` | Same 20 icons as `<symbol>`s, generated from the files above |

Individual files in `icons/` are the source of truth. `sprite.svg` is a
convenience copy generated from them (regenerate it from the individual
files if an icon changes; do not hand-edit one without the other).

## Palette (from `packages/ui/src/tokens.css`, read-only source)

Hexes below are copied from the shared tokens, not invented here.

| Token | Light | Dark | Use in these marks |
|---|---|---|---|
| `--logo-tile` | `#0b0b0d` | `#0b0b0d` (theme-independent, tokens.css:55) | App-icon tile |
| `--bg` / `--surface` | `#ffffff` | `#000000` / `#1c1c1e` | Paper on light / dark surfaces |
| `--bg-grouped` / `--surface-2` | `#f5f5f7` | `#000000` / `#2c2c2e` | App-icon glyph paper (`#f5f5f7`) |
| `--text` | `#1d1d1f` | `#f5f5f7` | Ink; icons inherit it via `currentColor` |
| `--text-2` | `#6e6e73` | `#a1a1a6` | Secondary icon colour via `currentColor` |
| `--accent` | `#0071e3` | `#0071e3` | Accent where a flat accent fill is needed on light/paper |
| `--accent-text` | `#0066cc` | `#2997ff` | App-icon apex node uses dark `#2997ff` (chosen for contrast on the near-black tile) |

Line icons use `stroke="currentColor"` and no fill, so they take the
text colour of their context. That is the only recolouring allowed:
change the CSS `color`, never the SVG palette (see don'ts).

## App icon — construction

Concept: a routed agent path drawn as an A-frame. Two legs rise from
node "feet" to an accent apex node; a horizontal shelf crossbar between
the legs hints at the storefront. It is a routing diagram first and a
letterform second, and it stays legible as a plain dark rounded square
at favicon/taskbar size.

- Canvas `512 × 512`, viewBox `0 0 512 512`. Module = `32` units
  (512 / 16). Tile corner radius `112` = 7 modules.
- Tile: full-canvas rect, fill `--logo-tile #0b0b0d`, flat.
- Legs: strokes `44` wide (`#f5f5f7`), round caps/joins, from
  `(256,152)` to `(148,372)` and `(364,372)`.
- Shelf crossbar: stroke `40`, `y=312`, `x=194 → 318`, attached
  between the legs.
- Nodes: feet circles `r=28` at `(148,372)` and `(364,372)` in paper;
  apex circle `r=30` at `(256,144)` in accent `#2997ff`.
- Glyph bounds: `x 120–392` (272 wide, centred on `256`), `y 114–400`.
  Internal padding is therefore ≥114 units on every side — the mark
  never touches the tile edge.
- 16 px behaviour: at 16 px the leg stroke is ~1.4 px and the apex
  node ~1.9 px across, so the dark tile, white A-route and blue apex
  dot all survive. Do not add detail below this size.

## Icon set — construction

- Canvas `24 × 24`, viewBox `0 0 24 24`, `width="24" height="24"`.
- Every icon: `fill="none"`, `stroke="currentColor"`,
  `stroke-width="1.8"` (7.5% of canvas), `stroke-linecap="round"`,
  `stroke-linejoin="round"`. The only fills are solid dots
  (`thread-list`, `ellipsis`, `dot`) in `currentColor`.
- Optical sizing: glyphs sit in a ~`4–20` inner box (2 px safe padding
  to the canvas edge) and centre on `(12,12)`; play, zap and
  chevron-right are shifted slightly right/down so they *look*
  centred, and circular icons (send, clock, search) use radius
  `8.6/6.4` so stroke weight does not bulge past the padding.
- One weight, one cap style, no filled areas except dots — at 16 px
  an icon reads as a silhouette of strokes, not as a picture.

## Clearspace and minimum sizes

- App icon external clearspace: keep at least `1/8` of the tile width
  (64 units at 512) free of other elements on all sides when the tile
  is placed as a standalone graphic. (Operating-system masks are the
  exception — see wiring notes.)
- App icon minimum size: `16 × 16` px digital. Preferred ≥32 px.
- Icons minimum size: `16 × 16` px. Detail-heavy icons
  (`file-diff`, `settings`, `agent`, `paperclip`) should be used at
  ≥20 px where space allows.
- Touch targets are a layout concern, not an icon concern: the icon
  may be 16–24 px inside a ≥44 px interactive target.

## Usage — decorative vs labelled

Decorative (icon sits next to visible text that already says it, or is
purely visual):

```html
<svg aria-hidden="true" focusable="false" ...><!-- icon paths --></svg>
```

Meaningful standalone (the icon itself carries information):

```html
<svg role="img" aria-label="..." ...><!-- icon paths --></svg>
```

Interactive icons: an icon-only button/action **must** have an
accessible name (`aria-label` on the button, or visually-hidden text).
Never make the SVG `<title>` the only name, and never drop the visible
label text to save space without adding that name. Colour is never the
only carrier of meaning — pair status icons with text.

Using the sprite instead of a file:

```html
<svg aria-hidden="true" focusable="false"><use href="sprite.svg#chat"/></svg>
```

(In a bundled build, inline the symbol or reference the sprite URL the
coordinator wires up — that wiring is out of scope here.)

## Do / don't

Do:

- Use the palette above; colour line icons through CSS `color`
  (`currentColor`) using token colours.
- Use flat shapes only, round caps/joins at `1.8` on the 24-grid.
- Keep the app-icon tile, glyph and node colours exactly as drawn.
- Respect clearspace and minimum sizes.

Don't:

- **No recolouring outside the palette** — no new brand hues, no
  per-icon colours not from the tokens.
- **No gradients** — no gradient washes, glows, shadows, or bevels on
  the tile, glyph, or icons (flat fills/strokes only).
- **No rotation, skew, stretch, or perspective** — icons stay upright
  and square-proportioned (`play`/`send` point their drawn way only).
- No adding outlines, drop shadows, stickers, or background blobs.
- No emoji substitutes, no icon-font approximations, no tracing or
  copying of other products' marks.
- No placing the app icon on busy/photo backgrounds without its tile;
  no cropping into the tile.
- No editing `app-icon.svg` geometry ad hoc — change it here first,
  then regenerate PNG/sprite outputs.

## Wiring into `apps/desktop` (coordinator step — NOT done here)

Existing behaviour (verified in `apps/desktop/src/lib.ts:236`):
`iconCandidatePaths()` prefers `apps/desktop/assets/icon.png`, then
`apps/web/public/logo.png` (currently 512×464, non-square), then
`apps/web/src/app/icon.png`. There is currently **no**
`apps/desktop/assets/` directory, so the desktop shell falls back to
the web logo today. No code change is needed to adopt the new icon —
only the file has to exist at the first candidate path.

Steps:

1. Export PNGs from `app-icon.svg` with a local SVG rasteriser,
   512/256/128 (check first):
   `Get-Command rsvg-convert, inkscape, magick`
   - librsvg: `rsvg-convert -w 512 -h 512 app-icon.svg -o app-icon-512.png`
     (repeat with `-w 256`, `-w 128`)
   - Inkscape: `inkscape app-icon.svg --export-type=png --export-filename=app-icon-512.png --export-width=512 --export-height=512`
   - ImageMagick: `magick -density 384 -background none app-icon.svg -resize 512x512 app-icon-512.png`
2. Verify each PNG really is the requested square size
   (`512×512`, `256×256`, `128×128`) before copying anything.
3. Copy the 512 PNG to `apps/desktop/assets/icon.png` (creating
   `assets/`). That alone makes the existing resolver pick it up for
   window/tray. Keep `app-icon-256.png` / `app-icon-128.png` beside the
   SVG in this folder for any later builder config. Do **not**
   overwrite `apps/web/public/logo.png` in this step — it is a
   different (non-square) asset and remains the resolver's fallback.
4. Electron-builder (later, if it is adopted): point its icon config
   at the 512 PNG (or the `.icns`/`.ico` it generates from it). Note
   the tile already has rounded corners with transparent corners
   outside; some OS masks round again, so visually check the built
   `.app`/installer icon and, if double-masking looks wrong, export a
   full-bleed square variant as a separate, approved change.

**Honest status at creation (2026-12-12):** `rsvg-convert`, `inkscape`
and `magick` were checked with `Get-Command` and **none is installed on
this machine**, so **no PNG was produced in this delivery** — only the
SVG sources above. Run step 1 on a machine that has one of those tools
(or let Electron-builder produce platform icons from the SVG/PNG later).
