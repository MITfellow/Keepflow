import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  computeEffectivePrice,
  effectivePriceAt,
  hashPromoCode,
  priceForSubscriber,
  type PlanVersionLike,
} from "./pricing.js";

/** Pure D8 pricing math: promo application table + grandfathering. */

function toMs(v: Date | string): number {
  return v instanceof Date ? v.getTime() : Date.parse(v);
}

describe("computeEffectivePrice (table)", () => {
  it("no promo: amount passes through, promoApplied false, no original", () => {
    const r = computeEffectivePrice({ model: "per_run", amountMinor: 1000, currency: "USD", displayText: "$10" });
    expect(r).toEqual({
      amountMinor: 1000,
      currency: "USD",
      model: "per_run",
      displayText: "$10",
      promoApplied: false,
    });
  });

  it("percent_off rounds to integer minor units and reports the original", () => {
    expect(computeEffectivePrice({ model: "per_run", amountMinor: 1000, currency: "USD" }, { kind: "percent_off", value: 25 })).toMatchObject({
      amountMinor: 750,
      originalAmountMinor: 1000,
      promoApplied: true,
    });
    // 999 * 67 / 100 = 669.33 -> 669
    expect(computeEffectivePrice({ model: "subscription", amountMinor: 999 }, { kind: "percent_off", value: 33 }).amountMinor).toBe(669);
    // 101 * 50 / 100 = 50.5 -> 51 (Math.round half-up)
    expect(computeEffectivePrice({ model: "per_run", amountMinor: 101 }, { kind: "percent_off", value: 50 }).amountMinor).toBe(51);
    expect(computeEffectivePrice({ model: "per_run", amountMinor: 500 }, { kind: "percent_off", value: 100 }).amountMinor).toBe(0);
  });

  it("amount_off_minor subtracts and floors at zero", () => {
    expect(computeEffectivePrice({ model: "per_run", amountMinor: 1000 }, { kind: "amount_off_minor", value: 250 })).toMatchObject({
      amountMinor: 750,
      originalAmountMinor: 1000,
      promoApplied: true,
    });
    expect(computeEffectivePrice({ model: "per_run", amountMinor: 100 }, { kind: "amount_off_minor", value: 250 }).amountMinor).toBe(0);
  });

  it("promo on a free/null-amount plan applies nothing", () => {
    const r = computeEffectivePrice({ model: "free", amountMinor: null, currency: null, displayText: "Free" }, { kind: "percent_off", value: 50 });
    expect(r.amountMinor).toBe(0);
    expect(r.promoApplied).toBe(false);
    expect(r.originalAmountMinor).toBeUndefined();
    expect(r.currency).toBeNull();
  });

  it("percent_off property: result stays within [0, base] and is an integer", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 1, max: 100 }),
        (base, pct) => {
          const r = computeEffectivePrice({ model: "per_run", amountMinor: base }, { kind: "percent_off", value: pct });
          return (
            Number.isInteger(r.amountMinor) &&
            r.amountMinor >= 0 &&
            r.amountMinor <= base &&
            r.amountMinor === Math.round((base * (100 - pct)) / 100) &&
            r.promoApplied === true &&
            r.originalAmountMinor === base
          );
        },
      ),
    );
  });

  it("amount_off property: result is max(0, base - value)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        (base, off) => {
          const r = computeEffectivePrice({ model: "per_run", amountMinor: base }, { kind: "amount_off_minor", value: off });
          return r.amountMinor === Math.max(0, base - off) && (base === 0 ? r.promoApplied === false : r.promoApplied === true);
        },
      ),
    );
  });
});

describe("effectivePriceAt + grandfathering", () => {
  const v1: PlanVersionLike = { effectiveAt: "2026-01-01T00:00:00.000Z", createdAt: "2025-12-01T00:00:00.000Z", amountMinor: 1000 };
  const v2: PlanVersionLike = { effectiveAt: "2026-02-01T00:00:00.000Z", createdAt: "2026-01-15T00:00:00.000Z", amountMinor: 1500 };
  const v3: PlanVersionLike = { effectiveAt: "2026-03-01T00:00:00.000Z", createdAt: "2026-02-15T00:00:00.000Z", amountMinor: 1200 };
  const versions = [v2, v3, v1]; // deliberately unsorted

  it("picks the latest effective_at <= at, null before the first version", () => {
    expect(effectivePriceAt(versions, "2025-12-31T00:00:00.000Z")).toBeNull();
    expect(effectivePriceAt(versions, "2026-01-01T00:00:00.000Z")).toBe(v1);
    expect(effectivePriceAt(versions, "2026-01-31T23:59:59.000Z")).toBe(v1);
    expect(effectivePriceAt(versions, "2026-02-01T00:00:00.000Z")).toBe(v2);
    expect(effectivePriceAt(versions, "2026-06-01T00:00:00.000Z")).toBe(v3);
    expect(effectivePriceAt([], "2026-06-01T00:00:00.000Z")).toBeNull();
  });

  it("does not mutate the input array", () => {
    const before = [...versions];
    effectivePriceAt(versions, "2026-06-01T00:00:00.000Z");
    expect(versions).toEqual(before);
  });

  it("subscriber stays grandfathered until the new plan's effectiveAt", () => {
    const subscribedAt = "2026-01-10T00:00:00.000Z";
    const atSubscribe = effectivePriceAt(versions, subscribedAt);
    expect(atSubscribe).toBe(v1);
    if (!atSubscribe) throw new Error("expected a plan at subscribe time");
    // 3-arg form (spec): new plan effective after subscription -> locked.
    expect(priceForSubscriber(atSubscribe, v2, subscribedAt)).toBe(1000);
    // Evaluated before v2 takes effect -> still locked.
    expect(priceForSubscriber(atSubscribe, v2, subscribedAt, "2026-01-31T00:00:00.000Z")).toBe(1000);
    // Evaluated at/after v2 effectiveAt -> new price applies.
    expect(priceForSubscriber(atSubscribe, v2, subscribedAt, "2026-02-01T00:00:00.000Z")).toBe(1500);
    expect(priceForSubscriber(atSubscribe, v2, subscribedAt, "2026-02-02T00:00:00.000Z")).toBe(1500);
  });

  it("subscriber under the current plan (no future plan) pays the current amount", () => {
    const subscribedAt = "2026-02-10T00:00:00.000Z";
    const atSubscribe = effectivePriceAt(versions, subscribedAt);
    if (!atSubscribe) throw new Error("expected a plan at subscribe time");
    expect(priceForSubscriber(atSubscribe, v2, subscribedAt)).toBe(1500);
  });

  it("free locked plan returns null amount", () => {
    const free: PlanVersionLike = { effectiveAt: "2026-01-01T00:00:00.000Z", amountMinor: null };
    expect(priceForSubscriber(free, v2, "2026-01-10T00:00:00.000Z")).toBeNull();
  });

  it("property: selected effectiveAt is monotonic non-decreasing in `at`", () => {
    const arbVersion = fc.record({
      effDays: fc.integer({ min: 0, max: 300 }),
      amount: fc.integer({ min: 0, max: 10_000 }),
    });
    fc.assert(
      fc.property(
        fc.array(arbVersion, { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 0, max: 300 }),
        fc.integer({ min: 0, max: 300 }),
        (raw, d1, d2) => {
          const base = Date.parse("2026-01-01T00:00:00.000Z");
          const plans: PlanVersionLike[] = raw.map((r) => ({
            effectiveAt: new Date(base + r.effDays * 86_400_000),
            amountMinor: r.amount,
          }));
          const [lo, hi] = d1 <= d2 ? [d1, d2] : [d2, d1];
          const atLo = effectivePriceAt(plans, new Date(base + lo * 86_400_000));
          const atHi = effectivePriceAt(plans, new Date(base + hi * 86_400_000));
          if (!atHi) return atLo === null;
          // hi is effective at the later time, so lo must be null or no later.
          if (!atLo) return true;
          return toMs(atLo.effectiveAt) <= toMs(atHi.effectiveAt);
        },
      ),
    );
  });

  it("property: a subscriber never pays more than the current plan before its effectiveAt, never the locked plan after", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 1, max: 100 }),
        (lockedAmt, currentAmt, subOffset, gapDays) => {
          const base = Date.parse("2026-01-01T00:00:00.000Z");
          const subscribedAt = new Date(base + subOffset * 86_400_000);
          const curEff = subscribedAt.getTime() + gapDays * 86_400_000;
          const locked: PlanVersionLike = { effectiveAt: new Date(base), amountMinor: lockedAmt };
          const current: PlanVersionLike = { effectiveAt: new Date(curEff), amountMinor: currentAmt };
          const before = priceForSubscriber(locked, current, subscribedAt, new Date(curEff - 1));
          const atEff = priceForSubscriber(locked, current, subscribedAt, new Date(curEff));
          return before === lockedAmt && atEff === currentAmt;
        },
      ),
    );
  });
});

describe("hashPromoCode", () => {
  it("is deterministic, trims, and differs per code", () => {
    expect(hashPromoCode("SAVE25")).toBe(hashPromoCode("  SAVE25  "));
    expect(hashPromoCode("SAVE25")).not.toBe(hashPromoCode("SAVE26"));
    expect(hashPromoCode("SAVE25")).toMatch(/^[0-9a-f]{64}$/);
  });
});
