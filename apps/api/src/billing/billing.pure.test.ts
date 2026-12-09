import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { availableBalance, creditsBalance, isBalanced, type LedgerEntryView } from "./ledger.js";
import { TestModeProvider } from "./provider.js";
import { planById, PLANS } from "./plans.js";

/** Pure M8 suites: ledger invariants + provider signing. */

describe("ledger invariants (properties)", () => {
  const arbTx = fc.record({
    txId: fc.string({ minLength: 1, maxLength: 8 }),
    amount: fc.integer({ min: 1, max: 1_000_000 }),
    creditAccount: fc.constantFrom("credits", "revenue") as fc.Arbitrary<string>,
  }).map((t) => [
    { txId: t.txId, account: t.creditAccount, amountMinor: t.amount },
    { txId: t.txId, account: "clearing", amountMinor: -t.amount },
  ]);

  it("every generated transaction pair is balanced", () => {
    fc.assert(fc.property(fc.array(arbTx, { maxLength: 20 }), (pairs) => {
      const entries = pairs.flat() as LedgerEntryView[];
      return isBalanced(entries);
    }));
  });

  it("a tampered entry breaks balance", () => {
    fc.assert(fc.property(arbTx, (pair) => {
      const tampered = pair.map((e, i) => (i === 0 ? { ...e, amountMinor: e.amountMinor + 1 } : e));
      return isBalanced(tampered as LedgerEntryView[]) === false;
    }));
  });

  it("credits balance counts only the credits account; available = balance − holds", () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 1_000_000 }),
      fc.integer({ min: 0, max: 1_000_000 }),
      (balance, held) => {
        const entries: LedgerEntryView[] = [
          { txId: "t1", account: "credits", amountMinor: balance },
          { txId: "t1", account: "clearing", amountMinor: -balance },
          { txId: "t2", account: "revenue", amountMinor: held },
          { txId: "t2", account: "clearing", amountMinor: -held },
        ];
        return creditsBalance(entries) === balance && availableBalance(balance, held) === balance - held;
      },
    ));
  });
});

describe("plans", () => {
  it("free is zero-priced; paid plans are positive integer minor units", () => {
    expect(planById("free")?.priceMinor).toBe(0);
    for (const p of PLANS) {
      expect(Number.isInteger(p.priceMinor)).toBe(true);
      if (p.id !== "free") expect(p.priceMinor).toBeGreaterThan(0);
    }
    expect(planById("nope")).toBeUndefined();
  });
});

describe("test-mode payment provider", () => {
  const provider = new TestModeProvider();

  it("signs and verifies webhooks; wrong signature fails", () => {
    const payload = JSON.stringify({ id: "evt_1", type: "payment.succeeded" });
    const sig = provider.signWebhook(payload);
    expect(provider.verifyWebhook(payload, sig)).toBe(true);
    expect(provider.verifyWebhook(payload, "deadbeef")).toBe(false);
    expect(provider.verifyWebhook(payload + " ", sig)).toBe(false);
  });

  it("checkout sessions are labeled test-mode", async () => {
    const session = await provider.createCheckout({
      workspaceId: "ws",
      amountMinor: 500,
      currency: "USD",
      kind: "topup",
      invoiceId: "inv-1",
    });
    expect(session.provider).toBe("test-mode");
    expect(session.status).toBe("test_mode");
    expect(session.sessionId).toMatch(/^test_topup_/);
  });
});
