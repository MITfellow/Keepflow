/**
 * Deterministic agent avatar generator (brief §6.2).
 * Tint: hash of id → one of 8 low-chroma OKLCH hues (§5.3).
 * Glyph: hash picks one of a curated set of abstract geometric marks.
 * Output colors are derived from the hue at render time; the raw hex
 * lives only in token-adjacent avatar math, never in component code.
 */

export const AVATAR_HUES = [25, 70, 120, 175, 220, 265, 310, 350] as const;

export function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic PRNG (same sequence everywhere; used for series/scores). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function avatarHue(id: string): number {
  const h = hashId(id);
  return AVATAR_HUES[h % AVATAR_HUES.length] ?? 220;
}

export type AvatarGlyph =
  | "ring"
  | "half-ring"
  | "quarter"
  | "bars"
  | "stack"
  | "nodes"
  | "wave"
  | "grid"
  | "tri"
  | "cross"
  | "dots"
  | "chevron"
  | "orbit"
  | "steps"
  | "arc"
  | "diamond";

const GLYPHS: readonly AvatarGlyph[] = [
  "ring",
  "half-ring",
  "quarter",
  "bars",
  "stack",
  "nodes",
  "wave",
  "grid",
  "tri",
  "cross",
  "dots",
  "chevron",
  "orbit",
  "steps",
  "arc",
  "diamond",
];

export function avatarGlyph(id: string): AvatarGlyph {
  const h = hashId(id);
  return GLYPHS[Math.floor(h / 8) % GLYPHS.length] ?? "ring";
}

/** Light/dark tint pair for a hue (brief §5.3). */
export function avatarColors(
  hue: number,
  theme: "light" | "dark",
): { bg: string; glyph: string } {
  return theme === "light"
    ? {
        bg: `oklch(0.94 0.03 ${hue})`,
        glyph: `oklch(0.42 0.08 ${hue})`,
      }
    : {
        bg: `oklch(0.28 0.04 ${hue})`,
        glyph: `oklch(0.82 0.07 ${hue})`,
      };
}

/**
 * SVG path/shape markup for a glyph, drawn in a 100x100 viewBox.
 * Stroke-based marks scale via vector-effect-free stroke widths that
 * the caller sets relative to the rendered size.
 */
export function glyphMarkup(glyph: AvatarGlyph): string {
  switch (glyph) {
    case "ring":
      return `<circle cx="50" cy="50" r="26" fill="none" stroke-width="9"/>`;
    case "half-ring":
      return `<path d="M24 62 A26 26 0 0 1 76 62" fill="none" stroke-width="9" stroke-linecap="round"/>`;
    case "quarter":
      return `<path d="M50 50 L50 24 A26 26 0 0 1 76 50 Z" fill="currentColor"/>`;
    case "bars":
      return `<rect x="26" y="52" width="10" height="28" rx="3"/><rect x="45" y="34" width="10" height="46" rx="3"/><rect x="64" y="20" width="10" height="60" rx="3"/>`;
    case "stack":
      return `<rect x="24" y="30" width="52" height="12" rx="6"/><rect x="24" y="50" width="38" height="12" rx="6"/><rect x="24" y="70" width="24" height="12" rx="6"/>`;
    case "nodes":
      return `<circle cx="32" cy="38" r="8"/><circle cx="68" cy="62" r="8"/><path d="M38 44 L62 56" stroke="currentColor" stroke-width="6" fill="none"/>`;
    case "wave":
      return `<path d="M20 58 Q35 34 50 58 T80 58" fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round"/>`;
    case "grid":
      return `<rect x="26" y="26" width="20" height="20" rx="5"/><rect x="54" y="26" width="20" height="20" rx="5"/><rect x="26" y="54" width="20" height="20" rx="5"/><rect x="54" y="54" width="20" height="20" rx="5"/>`;
    case "tri":
      return `<path d="M50 24 L78 74 L22 74 Z" fill="none" stroke="currentColor" stroke-width="8" stroke-linejoin="round"/>`;
    case "cross":
      return `<path d="M50 22 V78 M22 50 H78" stroke="currentColor" stroke-width="11" stroke-linecap="round"/>`;
    case "dots":
      return `<circle cx="34" cy="34" r="7"/><circle cx="66" cy="34" r="7"/><circle cx="50" cy="58" r="7"/><circle cx="34" cy="74" r="7"/><circle cx="66" cy="74" r="7"/>`;
    case "chevron":
      return `<path d="M28 38 L50 60 L72 38" fill="none" stroke="currentColor" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>`;
    case "orbit":
      return `<circle cx="50" cy="50" r="9"/><circle cx="50" cy="50" r="26" fill="none" stroke="currentColor" stroke-width="6"/>`;
    case "steps":
      return `<path d="M24 76 V56 H44 V38 H64 V24" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>`;
    case "arc":
      return `<path d="M26 74 A30 30 0 0 1 74 26" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round"/>`;
    case "diamond":
      return `<path d="M50 20 L76 50 L50 80 L24 50 Z" fill="none" stroke="currentColor" stroke-width="8" stroke-linejoin="round"/>`;
  }
}
