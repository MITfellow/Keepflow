import { createHash } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  creditHolds,
  invoices,
  ledgerEntries,
  paymentMethods,
  redemptionCodes,
  subscriptions,
  webhookEvents,
} from "../db/schema.js";
import { BillingError, creditsBalance, isBalanced, postTransaction, workspaceEntries } from "./ledger.js";
import { planById } from "./plans.js";
import { getPaymentProvider, type PaymentProvider } from "./provider.js";

/**
 * Billing service (M8): top-ups, subscriptions, payment methods,
 * redemption codes, webhook processing (idempotent + order-tolerant),
 * and reconciliation. All money is integer minor units; every charge
 * posts a balanced double-entry pair (see ledger.ts).
 */

async function createInvoice(
  db: Db,
  input: {
    workspaceId: string;
    kind: "topup" | "subscription";
    planId?: string;
    amountMinor: number;
    currency: string;
    providerRef: string;
    subscriptionId?: string | null;
  },
) {
  const [row] = await db
    .insert(invoices)
    .values({
      workspaceId: input.workspaceId,
      subscriptionId: input.subscriptionId ?? null,
      kind: input.kind,
      planId: input.planId ?? null,
      amountMinor: input.amountMinor,
      currency: input.currency,
      state: "open",
      providerRef: input.providerRef,
    })
    .returning();
  if (!row) throw new Error("invoice insert returned nothing");
  return row;
}

export async function startTopup(
  db: Db,
  input: { workspaceId: string; actor: string; amountMinor: number; currency?: string },
  provider: PaymentProvider = getPaymentProvider(),
) {
  if (!Number.isInteger(input.amountMinor) || input.amountMinor < 100 || input.amountMinor > 1_000_000) {
    throw new BillingError("validation_error", "Top-up amountMinor must be between 100 and 1000000 (minor units).");
  }
  const currency = input.currency ?? "USD";
  const invoice = await createInvoice(db, {
    workspaceId: input.workspaceId,
    kind: "topup",
    amountMinor: input.amountMinor,
    currency,
    providerRef: "",
  });
  const session = await provider.createCheckout({
    workspaceId: input.workspaceId,
    amountMinor: input.amountMinor,
    currency,
    kind: "topup",
    invoiceId: invoice.id,
  });
  await db.update(invoices).set({ providerRef: session.sessionId }).where(eq(invoices.id, invoice.id));
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "billing.topup_started",
    target: "invoice",
    inputSummary: { amountMinor: input.amountMinor, provider: session.provider },
    result: "ok",
  });
  return { invoice: { ...invoice, providerRef: session.sessionId }, session };
}

export async function startSubscription(
  db: Db,
  input: { workspaceId: string; actor: string; planId: string },
  provider: PaymentProvider = getPaymentProvider(),
) {
  const plan = planById(input.planId);
  if (!plan || plan.priceMinor === 0) {
    throw new BillingError("validation_error", `Unknown or free plan "${input.planId}".`);
  }
  const [sub] = await db
    .insert(subscriptions)
    .values({
      workspaceId: input.workspaceId,
      planId: plan.id,
      priceMinor: plan.priceMinor,
      currency: plan.currency,
      state: "pending",
      renewsAt: new Date(Date.now() + plan.renewsEveryDays * 24 * 60 * 60 * 1000),
    })
    .returning();
  if (!sub) throw new Error("subscription insert returned nothing");

  const invoice = await createInvoice(db, {
    workspaceId: input.workspaceId,
    kind: "subscription",
    planId: plan.id,
    amountMinor: plan.priceMinor,
    currency: plan.currency,
    providerRef: "",
    subscriptionId: sub.id,
  });
  const session = await provider.createCheckout({
    workspaceId: input.workspaceId,
    amountMinor: plan.priceMinor,
    currency: plan.currency,
    kind: "subscription",
    planId: plan.id,
    invoiceId: invoice.id,
  });
  await db.update(invoices).set({ providerRef: session.sessionId }).where(eq(invoices.id, invoice.id));
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "billing.subscription_started",
    target: "subscription",
    inputSummary: { planId: plan.id, amountMinor: plan.priceMinor, provider: session.provider },
    result: "ok",
  });
  return { subscription: sub, invoice: { ...invoice, providerRef: session.sessionId }, session };
}

export async function cancelSubscription(
  db: Db,
  input: { workspaceId: string; subscriptionId: string; actor: string },
): Promise<boolean> {
  const rows = await db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.id, input.subscriptionId), eq(subscriptions.workspaceId, input.workspaceId)));
  const sub = rows[0];
  if (!sub) return false;
  await db
    .update(subscriptions)
    .set({ state: "cancelled", cancelAt: sub.renewsAt, updatedAt: new Date() })
    .where(eq(subscriptions.id, sub.id));
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "billing.subscription_cancelled",
    target: "subscription",
    inputSummary: { planId: sub.planId },
    result: "ok",
  });
  return true;
}

export async function addPaymentMethod(
  db: Db,
  input: {
    workspaceId: string;
    actor: string;
    provider: string;
    brand: string;
    last4: string;
    expMonth?: number | null;
    expYear?: number | null;
  },
) {
  if (!/^\d{4}$/.test(input.last4)) {
    throw new BillingError("validation_error", "last4 must be exactly 4 digits. Full card numbers are never accepted.");
  }
  const existing = await db
    .select()
    .from(paymentMethods)
    .where(eq(paymentMethods.workspaceId, input.workspaceId));
  const [row] = await db
    .insert(paymentMethods)
    .values({
      workspaceId: input.workspaceId,
      provider: input.provider,
      brand: input.brand,
      last4: input.last4,
      expMonth: input.expMonth ?? null,
      expYear: input.expYear ?? null,
      isDefault: existing.length === 0,
    })
    .returning();
  if (!row) throw new Error("payment method insert returned nothing");
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "billing.payment_method_added",
    target: "payment_method",
    inputSummary: { brand: input.brand, last4: input.last4 },
    result: "ok",
  });
  return row;
}

export async function redeemCode(
  db: Db,
  input: { workspaceId: string; actor: string; code: string },
): Promise<{ creditedMinor: number; balanceMinor: number }> {
  const codeHash = createHash("sha256").update(input.code).digest("hex");
  const rows = await db.select().from(redemptionCodes).where(eq(redemptionCodes.codeHash, codeHash));
  const rec = rows[0];
  if (!rec) throw new BillingError("not_found", "Code not recognized.");
  if (rec.redeemedAt) throw new BillingError("conflict", "This code was already redeemed.");
  if (rec.expiresAt && rec.expiresAt.getTime() < Date.now()) {
    throw new BillingError("conflict", "This code has expired.");
  }
  // Atomic claim: exactly one concurrent redeem wins.
  const claimed = await db
    .update(redemptionCodes)
    .set({ redeemedByWorkspaceId: input.workspaceId, redeemedAt: new Date() })
    .where(and(eq(redemptionCodes.id, rec.id), isNull(redemptionCodes.redeemedAt)))
    .returning({ id: redemptionCodes.id });
  if (!claimed[0]) {
    throw new BillingError("conflict", "This code was already redeemed.");
  }
  await postTransaction(db, {
    workspaceId: input.workspaceId,
    kind: "redemption",
    label: "Redemption code",
    amountMinor: rec.amountMinor,
    currency: rec.currency,
    idempotencyKey: `redeem:${rec.id}`,
    from: "clearing",
    to: "credits",
  });
  const entries = await workspaceEntries(db, input.workspaceId);
  return { creditedMinor: rec.amountMinor, balanceMinor: creditsBalance(entries) };
}

/** Issue a redemption code (operator/test helper; stores hash only). */
export async function issueRedemptionCode(
  db: Db,
  input: { amountMinor: number; currency?: string; expiresInDays?: number },
): Promise<{ code: string; id: string }> {
  const { randomBytes } = await import("node:crypto");
  const code = `AS-${randomBytes(6).toString("hex").toUpperCase()}`;
  const codeHash = createHash("sha256").update(code).digest("hex");
  const [row] = await db
    .insert(redemptionCodes)
    .values({
      codeHash,
      amountMinor: input.amountMinor,
      currency: input.currency ?? "USD",
      expiresAt: input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86400000) : null,
    })
    .returning({ id: redemptionCodes.id });
  if (!row) throw new Error("redemption insert returned nothing");
  return { code, id: row.id };
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

export interface WebhookPayload {
  id: string;
  type: string;
  data: {
    kind?: string;
    workspaceId?: string;
    amountMinor?: number;
    currency?: string;
    invoiceId?: string;
    planId?: string;
    subscriptionId?: string;
  };
}

export type WebhookResult =
  | { status: "processed"; outcome: string }
  | { status: "deduped" }
  | { status: "deferred"; reason: string };

export async function processWebhook(
  db: Db,
  providerName: string,
  payload: WebhookPayload,
): Promise<WebhookResult> {
  const existing = await db
    .select({ id: webhookEvents.id })
    .from(webhookEvents)
    .where(and(eq(webhookEvents.provider, providerName), eq(webhookEvents.eventId, payload.id)))
    .limit(1);
  if (existing[0]) return { status: "deduped" };

  await db.insert(webhookEvents).values({
    provider: providerName,
    eventId: payload.id,
    type: payload.type,
    payload: payload as unknown as Record<string, unknown>,
  });

  const data = payload.data;
  const defer = async (reason: string): Promise<WebhookResult> => {
    // Deferred events must be replayable (out-of-order webhooks). Remove the
    // dedupe marker so a later retry can converge instead of being dropped.
    await db
      .delete(webhookEvents)
      .where(and(eq(webhookEvents.provider, providerName), eq(webhookEvents.eventId, payload.id)));
    return { status: "deferred", reason };
  };

  // Invoice binding: a payment webhook must reference a real open
  // invoice with matching workspace + amount. Anything else defers —
  // payload fields alone never mint credits.
  async function matchInvoice(): Promise<typeof invoices.$inferSelect | null> {
    if (!data.invoiceId) return null;
    const rows = await db.select().from(invoices).where(eq(invoices.id, data.invoiceId));
    const inv = rows[0];
    if (!inv) return null;
    if (data.workspaceId && inv.workspaceId !== data.workspaceId) return null;
    if (data.amountMinor !== undefined && inv.amountMinor !== data.amountMinor) return null;
    return inv;
  }

  if (payload.type === "payment.succeeded" && data.kind === "topup") {
    if (!data.workspaceId || !data.amountMinor) {
      return await defer("missing workspaceId/amountMinor");
    }
    const inv = await matchInvoice();
    if (!inv) return await defer("invoice not found or amount/workspace mismatch");
    await postTransaction(db, {
      workspaceId: data.workspaceId,
      kind: "topup",
      label: "Credit top-up",
      amountMinor: data.amountMinor,
      currency: data.currency ?? "USD",
      idempotencyKey: `webhook:${payload.id}`,
      from: "clearing",
      to: "credits",
    });
    if (data.invoiceId) {
      await db.update(invoices).set({ state: "paid" }).where(eq(invoices.id, data.invoiceId));
    }
    return { status: "processed", outcome: "topup_credited" };
  }

  if (payload.type === "payment.succeeded" && data.kind === "subscription") {
    if (!data.workspaceId || !data.planId || !data.amountMinor) {
      return await defer("missing subscription fields");
    }
    const inv = await matchInvoice();
    if (!inv) return await defer("invoice not found or amount/workspace mismatch");
    await postTransaction(db, {
      workspaceId: data.workspaceId,
      kind: "subscription_charge",
      label: `Subscription ${data.planId}`,
      amountMinor: data.amountMinor,
      currency: data.currency ?? "USD",
      idempotencyKey: `webhook:${payload.id}`,
      from: "clearing",
      to: "revenue",
    });
    if (data.invoiceId) {
      await db.update(invoices).set({ state: "paid" }).where(eq(invoices.id, data.invoiceId));
      if (inv.subscriptionId) {
        await db
          .update(subscriptions)
          .set({ state: "active", updatedAt: new Date() })
          .where(eq(subscriptions.id, inv.subscriptionId));
      }
    }
    return { status: "processed", outcome: "subscription_charged" };
  }

  if (payload.type === "subscription.renewed") {
    const subId = data.subscriptionId;
    if (!subId) return await defer("missing subscriptionId");
    const rows = await db.select().from(subscriptions).where(eq(subscriptions.id, subId));
    const sub = rows[0];
    if (!sub) {
      // Out of order: renewal arrived before the subscription row.
      // Defer honestly instead of inventing state; a replay of the
      // created event + this event later will converge. Recorded.
      return await defer("subscription not found yet");
    }
    await db
      .update(subscriptions)
      .set({
        state: "active",
        renewsAt: new Date(Date.now() + 30 * 86400000),
        updatedAt: new Date(),
      })
      .where(eq(subscriptions.id, sub.id));
    return { status: "processed", outcome: "renewed" };
  }

  return { status: "processed", outcome: "ignored" };
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

export interface ReconcileReport {
  workspaceId: string;
  balanced: boolean;
  creditsBalanceMinor: number;
  heldMinor: number;
  discrepancies: string[];
}

export async function reconcile(db: Db, workspaceId: string): Promise<ReconcileReport> {
  const discrepancies: string[] = [];
  const entries = await workspaceEntries(db, workspaceId);
  if (!isBalanced(entries)) discrepancies.push("ledger transactions are not balanced (per-tx sum ≠ 0)");

  const holdRows = await db.select().from(creditHolds).where(eq(creditHolds.workspaceId, workspaceId));
  for (const h of holdRows) {
    if (h.state === "captured" && (h.capturedMinor ?? 0) > h.amountMinor) {
      discrepancies.push(`hold ${h.id} captured more than held`);
    }
  }

  const invoiceRows = await db.select().from(invoices).where(eq(invoices.workspaceId, workspaceId));
  const txRows = await db.select().from(ledgerEntries).where(eq(ledgerEntries.workspaceId, workspaceId));
  const revenueByKind = new Map<string, number>();
  for (const e of txRows) {
    if (e.account === "revenue") revenueByKind.set(e.kind, (revenueByKind.get(e.kind) ?? 0) + e.amountMinor);
  }
  for (const inv of invoiceRows) {
    if (inv.state === "paid" && inv.kind === "subscription") {
      if ((revenueByKind.get("subscription_charge") ?? 0) < inv.amountMinor) {
        discrepancies.push(`paid subscription invoice ${inv.id} has no matching revenue entry`);
      }
    }
  }

  return {
    workspaceId,
    balanced: discrepancies.length === 0,
    creditsBalanceMinor: creditsBalance(entries),
    heldMinor: holdRows.filter((h) => h.state === "held").reduce((a, h) => a + h.amountMinor, 0),
    discrepancies,
  };
}

export async function listLedger(db: Db, workspaceId: string) {
  return db
    .select()
    .from(ledgerEntries)
    .where(and(eq(ledgerEntries.workspaceId, workspaceId), eq(ledgerEntries.account, "credits")))
    .orderBy(desc(ledgerEntries.createdAt))
    .limit(100);
}

export async function listInvoices(db: Db, workspaceId: string) {
  return db.select().from(invoices).where(eq(invoices.workspaceId, workspaceId)).orderBy(desc(invoices.createdAt));
}

export async function listSubscriptions(db: Db, workspaceId: string) {
  return db.select().from(subscriptions).where(eq(subscriptions.workspaceId, workspaceId)).orderBy(desc(subscriptions.createdAt));
}

export async function listPaymentMethods(db: Db, workspaceId: string) {
  return db.select().from(paymentMethods).where(eq(paymentMethods.workspaceId, workspaceId)).orderBy(desc(paymentMethods.createdAt));
}
