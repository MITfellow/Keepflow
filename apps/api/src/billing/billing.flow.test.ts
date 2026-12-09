import { afterAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  auditEvents,
  creditHolds,
  invoices,
  ledgerEntries,
  paymentMethods,
  redemptionCodes,
  sessions,
  subscriptions,
  users,
  webhookEvents,
  workspaces,
  workspaceMembers,
} from "../db/schema.js";
import { getBalance, holdCredits, captureHold, releaseHold } from "./ledger.js";
import { TestModeProvider } from "./provider.js";
import { issueRedemptionCode, reconcile } from "./service.js";

/**
 * Billing flows against the real database (M8): top-up → webhook →
 * balance; webhook replay dedupe; out-of-order renewal deferred;
 * holds capture/release arithmetic; subscription purchase journey;
 * payment methods; redemption single-use; reconciliation clean +
 * tamper-detected. Skipped honestly when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("billing (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const provider = new TestModeProvider();
  const stamp = Date.now();
  let cookie = "";
  let workspaceId = "";
  const userIds: string[] = [];

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      const owned = userIds.length
        ? await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.ownerId, userIds))
        : [];
      const wsIds = owned.map((w) => w.id);
      if (wsIds.length) {
        await db.delete(redemptionCodes).where(inArray(redemptionCodes.redeemedByWorkspaceId, wsIds));
        await db.delete(creditHolds).where(inArray(creditHolds.workspaceId, wsIds));
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
        await db.delete(ledgerEntries).where(inArray(ledgerEntries.workspaceId, wsIds));
        await db.delete(invoices).where(inArray(invoices.workspaceId, wsIds));
        await db.delete(subscriptions).where(inArray(subscriptions.workspaceId, wsIds));
        await db.delete(paymentMethods).where(inArray(paymentMethods.workspaceId, wsIds));
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
        await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
      }
      await db.delete(redemptionCodes).where(eq(redemptionCodes.amountMinor, 777));
      await db.delete(webhookEvents).where(inArray(webhookEvents.eventId, [`evt-topup-${stamp}`, `evt-topup-${stamp}-replay`, `evt-sub-renew-early-${stamp}`, `evt-sub-renew-late-${stamp}`, `evt-sub-charge-${stamp}`]));
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  async function setup() {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email: `bill-${stamp}@example.invalid`, password: "correct-horse-battery", name: "Bill" },
    });
    expect(res.statusCode).toBe(201);
    userIds.push((res.json() as { userId: string }).userId);
    cookie = String(res.headers["set-cookie"]).split(";")[0] ?? "";
    const list = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie } });
    workspaceId = (list.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(workspaceId).toBeTruthy();
  }

  async function postWebhook(payload: unknown, sign = true) {
    const raw = JSON.stringify(payload);
    return app.inject({
      method: "POST",
      url: "/v1/billing/webhooks/test-mode",
      headers: {
        "content-type": "application/json",
        "x-webhook-signature": sign ? provider.signWebhook(raw) : "bad-signature",
      },
      payload: raw,
    });
  }

  it("setup", async () => {
    await setup();
  });

  it("top-up journey: checkout → signed webhook → balance credited once (replay deduped)", async () => {
    const topup = await app.inject({
      method: "POST",
      url: "/v1/billing/topup",
      payload: { amountMinor: 2500, currency: "USD" },
      headers: { cookie },
    });
    expect(topup.statusCode).toBe(200);
    const { invoiceId, sessionId } = topup.json() as { invoiceId: string; sessionId: string };
    expect(sessionId).toMatch(/^test_topup_/);

    const payload = {
      id: `evt-topup-${stamp}`,
      type: "payment.succeeded",
      data: { kind: "topup", workspaceId, amountMinor: 2500, currency: "USD", invoiceId },
    };
    const first = await postWebhook(payload);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ status: "processed", outcome: "topup_credited" });

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    expect(await getBalance(db, workspaceId)).toBe(2500);

    // Replay: same event id → deduped, balance unchanged.
    const replay = await postWebhook(payload);
    expect(replay.json()).toMatchObject({ status: "deduped" });
    expect(await getBalance(db, workspaceId)).toBe(2500);

    // Bad signature rejected.
    const bad = await postWebhook({ ...payload, id: `evt-topup-${stamp}-replay` }, false);
    expect(bad.statusCode).toBe(401);

    // Invoice marked paid.
    const invRes = await app.inject({ method: "GET", url: "/v1/billing/invoices", headers: { cookie } });
    const inv = (invRes.json() as { items: Array<{ id: string; state: string }> }).items.find((i) => i.id === invoiceId);
    expect(inv?.state).toBe("paid");
  });

  it("holds: reserve → capture actual (remainder freed) → release; over-hold rejected", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    await expect(holdCredits(db, { workspaceId, amountMinor: 999_999 })).rejects.toMatchObject({
      code: "insufficient_credits",
    });

    const hold = await holdCredits(db, { workspaceId, amountMinor: 1000, idempotencyKey: `hold-${stamp}` });
    const again = await holdCredits(db, { workspaceId, amountMinor: 1000, idempotencyKey: `hold-${stamp}` });
    expect(again.id).toBe(hold.id); // idempotent

    await captureHold(db, { holdId: hold.id, actualMinor: 400 });
    expect(await getBalance(db, workspaceId)).toBe(2100); // 2500 - 400

    const hold2 = await holdCredits(db, { workspaceId, amountMinor: 500 });
    await releaseHold(db, { holdId: hold2.id });
    expect(await getBalance(db, workspaceId)).toBe(2100); // release moves nothing

    await expect(captureHold(db, { holdId: hold2.id, actualMinor: 1 })).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("subscription journey + out-of-order renewal is deferred, converges after create", async () => {
    const sub = await app.inject({
      method: "POST",
      url: "/v1/billing/subscriptions",
      payload: { planId: "plus" },
      headers: { cookie },
    });
    expect(sub.statusCode).toBe(200);
    const { subscriptionId, invoiceId } = sub.json() as { subscriptionId: string; invoiceId: string };

    // Renewal arrives BEFORE any charge event exists for it: still
    // processed against the subscription row (created at checkout).
    const early = await postWebhook({
      id: `evt-sub-renew-early-${stamp}`,
      type: "subscription.renewed",
      data: { subscriptionId },
    });
    expect(early.json()).toMatchObject({ status: "processed", outcome: "renewed" });

    // Unknown subscription → deferred, not crashed.
    const deferred = await postWebhook({
      id: `evt-sub-renew-late-${stamp}`,
      type: "subscription.renewed",
      data: { subscriptionId: "00000000-0000-0000-0000-000000000000" },
    });
    expect(deferred.json()).toMatchObject({ status: "deferred" });

    const charge = await postWebhook({
      id: `evt-sub-charge-${stamp}`,
      type: "payment.succeeded",
      data: { kind: "subscription", workspaceId, planId: "plus", amountMinor: 1200, currency: "USD", invoiceId },
    });
    expect(charge.json()).toMatchObject({ status: "processed", outcome: "subscription_charged" });

    const list = await app.inject({ method: "GET", url: "/v1/billing/subscriptions", headers: { cookie } });
    const mine = (list.json() as Array<{ id: string; planId: string; state: string }>).find((s) => s.id === subscriptionId);
    expect(mine).toMatchObject({ planId: "plus", state: "active" });

    const cancel = await app.inject({
      method: "DELETE",
      url: `/v1/billing/subscriptions/${subscriptionId}`,
      headers: { cookie },
    });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json()).toMatchObject({ cancelled: true });
  });

  it("payment methods: add (last4 only) and list; full numbers rejected by shape", async () => {
    const added = await app.inject({
      method: "POST",
      url: "/v1/billing/payment-methods",
      payload: { provider: "test-mode", brand: "Visa", last4: "4242", expMonth: 12, expYear: 2030 },
      headers: { cookie },
    });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ brand: "Visa", last4: "4242", isDefault: true });

    const bad = await app.inject({
      method: "POST",
      url: "/v1/billing/payment-methods",
      payload: { provider: "test-mode", brand: "Visa", last4: "42" },
      headers: { cookie },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("redemption: single-use credit; reuse conflicts", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const { code } = await issueRedemptionCode(db, { amountMinor: 777 });
    const res = await app.inject({
      method: "POST",
      url: "/v1/redeem",
      payload: { code },
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ creditedMinor: 777 });

    const reuse = await app.inject({
      method: "POST",
      url: "/v1/redeem",
      payload: { code },
      headers: { cookie },
    });
    expect(reuse.statusCode).toBe(409);
  });

  it("reconciliation passes clean, then flags a tampered entry", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const clean = await reconcile(db, workspaceId);
    expect(clean.balanced).toBe(true);
    expect(clean.discrepancies).toEqual([]);

    const [tampered] = await db
      .insert(ledgerEntries)
      .values({
        workspaceId,
        account: "credits",
        txId: `tamper-${stamp}`,
        kind: "tamper",
        label: "tamper",
        amountMinor: 1,
        currency: "USD",
      })
      .returning({ id: ledgerEntries.id });
    const flagged = await reconcile(db, workspaceId);
    expect(flagged.balanced).toBe(false);
    expect(flagged.discrepancies.join(" ")).toMatch(/balanced/);

    if (tampered) {
      await db.delete(ledgerEntries).where(eq(ledgerEntries.id, tampered.id));
    }
    const again = await reconcile(db, workspaceId);
    expect(again.balanced).toBe(true);
  });
});
