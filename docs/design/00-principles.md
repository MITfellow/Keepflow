# Principles — AgentStore frontend design

Written per the Frontend/UI Master Build Prompt §3.1, in my own words, with the decisions
made where the brief is open (see `decisions.md`). Date: 2026-12-08.

## The one-sentence feel

A quiet, large-format editorial store: a well-printed magazine that happens to be a
precision instrument. Calm, premium, obviously well made — Apple Store polish, entirely
its own thing, original artwork only.

## How the design earns trust (the product is trust)

An agent acts on a person's behalf, so the interface's job is to make capability, cost,
and risk the clearest, calmest things on screen. Permissions are written in plain
sentences ("Can read your email. Cannot send messages without asking you."), costs are
stated before commitment, and the audit trail is one glance away. No alarm theatre, no
hype words, no exclamation marks.

## Hierarchy rules (non-negotiable)

1. **Typography is the interface.** Size, weight, and white space create hierarchy —
   not boxes, borders, or color. Large confident titles do most of the design work.
2. **One accent, used sparingly.** The product is neutral (white/black/grays) plus one
   blue. The accent may appear only on the single primary action, the active nav item,
   text links, selected states, and the focus ring. Semantic colors are tiny — text,
   icons, dots — never fills (one exception: a faint amber banner tint for high risk).
3. **Big and calm.** Generous space, large imagery, few elements per screen, one focal
   point per viewport. If two things compete, remove one.
4. **Content first, chrome last.** Navigation is translucent and recedes. Space first,
   hairlines second, surface fills third. Never a card inside a card.
5. **Precision.** 4px grid, optical alignment, consistent radii, tabular numbers,
   pixel-snapped hairlines. The details nobody notices are what make it feel expensive.
6. **Motion explains.** Animation shows where things come from and go to (card →
   story expansion, sheet rising from its button). Never decorative. Always 60fps.
   `prefers-reduced-motion` replaces movement with short fades.
7. **One concept, one component, one look.** `AddButton` looks and behaves identically
   in every row, card, and detail page, driven by one state hook.
8. **Restraint beats richness.** When unsure, remove. Add only when removal hurts.

## The quality contract (checked at every review)

- **Color budget:** one accent hue; semantic colors only as small text/icon/dot.
  Multi-hue exists only inside generated avatars and editorial art, low-chroma.
- **Grayscale test:** hierarchy and primary action must survive grayscale conversion.
- **Squint test:** focal point and reading order clear when blurred.
- **Type discipline:** at most five text styles per screen; two weights per component.
- **One container level.** No cards in cards.
- **No decoration:** no gradients in UI chrome (soft tint gradient inside avatars/art
  only); shadows only on floating layers; no glassmorphism beyond navigation bars.
- **Tokens only:** every color/size/space/radius/duration/shadow from tokens; lint
  bans arbitrary values and raw hex outside the token file.
- **Real content:** no lorem ipsum, no emoji icons, no placeholder boxes in final screens.
- **Complete states:** hover (pointer only), pressed, focus-visible, disabled, loading,
  selected — and loading/empty/error/offline for every data view.
- **Zero layout shift:** reserve space; skeletons match final layout exactly.
- **Both themes designed:** light and dark each composed, not inverted; AA in both.

## Decisions taken where the brief is open

Full record in `decisions.md`. Headlines: app lives at `apps/web` in the pnpm-workspace
monorepo (ADR-0002 wins over the brief's root-`src/` sketch); Tailwind v4 CSS-first
tokens; Sheet is Radix Dialog in P1 (vaul drag at P10); brief §5 token values supersede
backend doc 08 values for implementation; Inter Variable via npm package; mock layer at
P2; Storybook install deferred past Checkpoint 1 for disk reasons (recorded, not hidden).

## Voice

Calm, plain, specific, human. Sentence case everywhere. Buttons start with a verb and
name the outcome ("Add", "Open", "Approve", "Hire for $X"). Errors say what happened
and what to do next, in one or two sentences, never blaming the person, raw codes behind
a "Technical details" disclosure. Curly quotes, true ellipsis, en dashes, non-breaking
space between number and unit, Intl for all numbers/currency/dates/plurals.
