import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { computeTrustScore, type TrustComponents } from "./service.js";

/** Pure trust-score properties (M10). */

const arbComponents = (): fc.Arbitrary<TrustComponents> =>
  fc.record({
    successRate: fc.double({ min: 0, max: 1, noNaN: true }),
    rating: fc.option(fc.double({ min: 0, max: 5, noNaN: true }), { nil: null }),
    ratingCount: fc.integer({ min: 0, max: 100000 }),
    evalScore: fc.option(fc.double({ min: 0, max: 1, noNaN: true }), { nil: null }),
    sampleSize: fc.integer({ min: 0, max: 100000 }),
  });

describe("computeTrustScore", () => {
  it("is null under 10 samples or without a success rate", () => {
    fc.assert(fc.property(arbComponents(), (c) => {
      if (c.sampleSize < 10) return computeTrustScore(c).score === null;
      return true;
    }));
    expect(computeTrustScore({ successRate: null, rating: 4, ratingCount: 1, evalScore: 0.5, sampleSize: 100 }).score).toBeNull();
    expect(computeTrustScore({ successRate: 0.9, rating: 4, ratingCount: 1, evalScore: 0.5, sampleSize: 100 }).note).toMatch(/server-side/);
    expect(computeTrustScore({ successRate: 0.9, rating: 4, ratingCount: 1, evalScore: 0.5, sampleSize: 100 }).score).not.toBeNull();
  });

  it("score is bounded 0..100", () => {
    fc.assert(fc.property(arbComponents(), (c) => {
      const s = computeTrustScore(c).score;
      return s === null || (s >= 0 && s <= 100);
    }));
  });

  it("monotonic in success rate, rating, and eval score", () => {
    fc.assert(fc.property(arbComponents(), (c) => {
      const base = { ...c, sampleSize: Math.max(c.sampleSize, 50) };
      const s0 = computeTrustScore(base).score ?? -1;
      const s1 = computeTrustScore({ ...base, successRate: Math.min(1, (base.successRate ?? 0) + 0.1) }).score ?? -1;
      const s2 = computeTrustScore({ ...base, rating: Math.min(5, (base.rating ?? 0) + 0.5) }).score ?? -1;
      const s3 = computeTrustScore({ ...base, evalScore: Math.min(1, (base.evalScore ?? 0) + 0.1) }).score ?? -1;
      return s1 >= s0 && s2 >= s0 && s3 >= s0;
    }));
  });
});
