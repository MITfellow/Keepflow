import { afterEach, describe, expect, it } from "vitest";
import {
  FinanceError,
  TEST_MODE_PAYOUT_LABEL,
  assertValidPeriod,
  computeFeeMinor,
  kybStatus,
  lastPeriods,
  periodBounds,
  periodOf,
  platformFeeBps,
  splitAmounts,
  testModePayoutProvider,
} from "./service.js";

/**
 * Pure fee/period math for D9 finance. No DB: splitAmounts is the
 * single shared split (statement preview == poster), round-half-up
 * on positive minor units.
 */
describe("finance pure math", () => {
  const savedFeeBps = process.env.PLATFORM_FEE_BPS;
  afterEach(() => {
    if (savedFeeBps === undefined) delete process.env.PLATFORM_FEE_BPS;
    else process.env.PLATFORM_FEE_BPS = savedFeeBps;
  });

  it("splitAmounts table incl. rounding (30% default)", () => {
    const cases: Array<[number, number, number, number]> = [
      // gross, bps, fee, net
      [0, 3000, 0, 0],
      [10_000, 3000, 3_000, 7_000],
      [12_500, 3000, 3_750, 8_750],
      [999, 3000, 300, 699], // 299.7 -> 300
      [1, 3000, 0, 1], // 0.3 -> 0
      [5, 5000, 3, 2], // 2.5 -> 3 (round half up)
      [15, 5000, 8, 7], // 7.5 -> 8
      [100, 10_000, 100, 0],
      [100, 0, 0, 100],
      [333, 3333, 111, 222], // 110.9889 -> 111
    ];
    for (const [gross, bps, fee, net] of cases) {
      expect(splitAmounts(gross, bps), `gross=${gross} bps=${bps}`).toEqual({
        grossMinor: gross,
        feeMinor: fee,
        netMinor: net,
      });
      expect(computeFeeMinor(gross, bps)).toBe(fee);
    }
  });

  it("splitAmounts: negative gross never yields a negative fee; invalid inputs throw 422", () => {
    expect(splitAmounts(-500, 3000)).toEqual({ grossMinor: -500, feeMinor: 0, netMinor: -500 });
    expect(() => splitAmounts(10.5, 3000)).toThrow(FinanceError);
    expect(() => splitAmounts(100, -1)).toThrow(FinanceError);
    expect(() => splitAmounts(100, 10_001)).toThrow(FinanceError);
    expect(() => splitAmounts(100, 29.5)).toThrow(FinanceError);
  });

  it("platformFeeBps: default 3000, env override, invalid falls back to default", () => {
    delete process.env.PLATFORM_FEE_BPS;
    expect(platformFeeBps()).toBe(3000);
    process.env.PLATFORM_FEE_BPS = "1500";
    expect(platformFeeBps()).toBe(1500);
    process.env.PLATFORM_FEE_BPS = "0";
    expect(platformFeeBps()).toBe(0);
    process.env.PLATFORM_FEE_BPS = "not-a-number";
    expect(platformFeeBps()).toBe(3000);
    process.env.PLATFORM_FEE_BPS = "10001";
    expect(platformFeeBps()).toBe(3000);
    expect(platformFeeBps({ PLATFORM_FEE_BPS: "2500" })).toBe(2500);
    expect(platformFeeBps({})).toBe(3000);
  });

  it("periodBounds: UTC month window; invalid periods rejected", () => {
    const { start, end } = periodBounds("2026-11");
    expect(start.toISOString()).toBe("2026-11-01T00:00:00.000Z");
    expect(end.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    const dec = periodBounds("2026-12");
    expect(dec.end.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    for (const bad of ["2026-13", "2026-00", "2026-1", "26-11", "2026/11", "", "abcd-ef"]) {
      expect(() => periodBounds(bad), bad).toThrow(FinanceError);
      expect(() => assertValidPeriod(bad), bad).toThrow(FinanceError);
    }
    expect(() => assertValidPeriod("2026-02")).not.toThrow();
  });

  it("periodOf + lastPeriods across year boundary", () => {
    expect(periodOf(new Date("2026-12-10T23:59:59.000Z"))).toBe("2026-12");
    expect(lastPeriods(new Date("2026-12-10T00:00:00.000Z"), 3)).toEqual([
      "2026-10",
      "2026-11",
      "2026-12",
    ]);
    expect(lastPeriods(new Date("2027-01-15T00:00:00.000Z"), 2)).toEqual(["2026-12", "2027-01"]);
    expect(lastPeriods(new Date("2026-12-10T00:00:00.000Z"), 0)).toEqual(["2026-12"]);
  });

  it("kybStatus + test-mode provider are honestly labelled", async () => {
    expect(kybStatus("unverified")).toMatchObject({
      verificationState: "unverified",
      configured: false,
      provider: "not_configured",
    });
    expect(kybStatus("verified")).toMatchObject({ verificationState: "verified", configured: false });
    expect(TEST_MODE_PAYOUT_LABEL).toContain("no real money moved");
    expect(testModePayoutProvider.id).toBe("test_mode");
    expect(testModePayoutProvider.label).toBe(TEST_MODE_PAYOUT_LABEL);
    const initiated = await testModePayoutProvider.initiate({
      statementId: "00000000-0000-0000-0000-000000000001",
      organizationId: "00000000-0000-0000-0000-000000000002",
      amountMinor: 8750,
      currency: "USD",
    });
    expect(initiated.status).toBe("paid");
    expect(initiated.providerRef).toMatch(/^test_payout_[0-9a-f]+$/);
  });
});
