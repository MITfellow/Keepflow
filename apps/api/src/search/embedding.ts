/**
 * Local deterministic embeddings (M13): hashing term-frequency vectors
 * (384 dims, L2-normalized) — no model key or network needed, fully
 * reproducible. Stored in pgvector; cosine distance via `<=>`.
 * Quality is lexical-semantic (shared vocabulary), complementing FTS +
 * trigram rather than replacing them.
 */
export const EMBEDDING_DIMENSIONS = 384;

function fnv1a(token: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < token.length; i += 1) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function embedText(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const token of tokens) {
    if (token.length < 2) continue;
    const h = fnv1a(token);
    const idx = h % EMBEDDING_DIMENSIONS;
    const sign = (h >>> 16) % 2 === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign;
  }
  const norm = Math.sqrt(vec.reduce((a, v) => a + v * v, 0));
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}

/** The same text the FTS index covers, for embedding symmetry. */
export function manifestSearchText(m: {
  name: string;
  tagline: string;
  description: string;
  categories: string[];
  canDo?: string[];
  publisher?: { name: string };
}): string {
  return [
    m.name,
    m.tagline,
    m.description,
    (m.categories ?? []).join(" "),
    (m.canDo ?? []).join(" "),
    m.publisher?.name ?? "",
  ].join(" ");
}

export function toVectorLiteral(vec: number[]): string {
  return `[${vec.map((n) => n.toFixed(6)).join(",")}]`;
}

/** Cosine similarity helper for tests/clients (pgvector does it in SQL). */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return dot;
}
