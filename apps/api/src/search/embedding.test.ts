import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  cosineSimilarity,
  embedText,
  manifestSearchText,
  toVectorLiteral,
} from "./embedding.js";

/**
 * The embedding is used by raw SQL in search/service.ts and by the seed.
 * A dimension or format mismatch would only surface at search time, so pin
 * the contract here (no network, no database, fully deterministic).
 */
describe("local deterministic embeddings", () => {
  it("returns a fixed dimension of finite, L2-normalized values", () => {
    const v = embedText("Inbox summary for the finance team");
    expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(v.every(Number.isFinite)).toBe(true);
    const norm = Math.sqrt(v.reduce((sum, n) => sum + n * n, 0));
    expect(norm).toBeCloseTo(1, 6);
  });

  it("is deterministic and self-similar", () => {
    const a = embedText("Inbox summary");
    const b = embedText("Inbox summary");
    expect(a).toEqual(b);
    expect(cosineSimilarity(a, b)).toBeCloseTo(1, 6);
  });

  it("returns an explicitly zero vector for text with no usable tokens", () => {
    const v = embedText("   !!! ...  a  ");
    expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(v.every((n) => n === 0)).toBe(true);
  });

  it("emits a pgvector-compatible literal with the declared dimension", () => {
    const literal = toVectorLiteral(embedText("calendar"));
    expect(literal).toMatch(/^\[(-?\d+\.\d{6},){383}-?\d+\.\d{6}\]$/);
    expect(literal.split(",")).toHaveLength(EMBEDDING_DIMENSIONS);
  });

  it("uses the same text for FTS and embedding paths", () => {
    const manifest = {
      name: "Brief Builder",
      tagline: "Daily briefs",
      description: "Summarizes your inbox",
      categories: ["productivity"],
      canDo: ["summarize email"],
      publisher: { name: "Northwind Labs" },
    };
    const text = manifestSearchText(manifest);
    expect(text).toContain("Brief Builder");
    expect(text).toContain("summarize email");
    expect(text).toContain("Northwind Labs");
    expect(embedText(text)).toEqual(embedText(text));
  });
});
