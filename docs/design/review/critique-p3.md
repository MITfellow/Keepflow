# P3 critique — Discover, Agents, Stories

Date: 2026-12-08. Captures: `discover/`, `agents/`, `story/` (390 + 1280).

## Round 1 problems found and fixed

1. **Story art bled under the sidebar** (100vw trick): art covered the
   sidebar and created horizontal overflow at 1280. Fixed: bleed is now
   container-scoped (negates page padding only). Verified: no h-overflow
   (`scrollWidth 1265 < 1280`), art edge-to-edge within content.
2. **Collection panel swallowed tonal buttons** (surface-2 on surface-2):
   Add/Hire pills lost their fill. Fixed: panel is now `surface` with a
   hairline border; tonal buttons pop correctly.
3. **Duplicate hero copy:** eyebrow "Agent of the Day" + identical title +
   date line repeating the label. Fixed: story retitled; date line cleaned.

## Passing

- Discover rhythm alternates dense/visual modules; no two heavy visual
  modules back to back. Shelves peek correctly; rows carry live AddButtons.
- Agents hero carousel + use-case chips + sticky filter bar read cleanly
  at 390 and 1280; sidebar brand (logo tile) integrates without chrome noise.
- Grayscale/squint: titles and primary pills dominate; accent confined to
  actions/links/active states.

## Known limits carried forward

- Shared-element story expansion is wired via framer-motion `layoutId`;
  cross-route animation fidelity to be judged in P4 polish pass.
- Filter bar operates over the first 50 catalog results (mock pagination);
  P7 search does full server filtering.
