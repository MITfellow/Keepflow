import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { desc, eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { workspaceMembers, workspaces } from "../db/schema.js";
import { requireAuth, requireMember } from "../auth.js";
import { planById } from "../billing/plans.js";
import { getPaymentProvider, isWebhookSecretConfigured } from "../billing/provider.js";
import { BillingError } from "../billing/ledger.js";
import {
  addPaymentMethod,
  cancelSubscription,
  listInvoices,
  listLedger,
  listPaymentMethods,
  listSubscriptions,
  processWebhook,
  reconcile,
  redeemCode,
  startSubscription,
  startTopup,
  type WebhookPayload,
} from "../billing/service.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Billing routes (M8). Workspace comes from ?workspaceId= or, when
 * omitted, the caller's newest membership (the web client's billing
 * pages don't carry a workspace id yet). Money is integer minor units;
 * responses match the web contract shapes.
 */

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

const ListOut = (itemSchema: Record<string, unknown>) => ({
  type: "object",
  required: ["items"],
  properties: { items: { type: "array", items: itemSchema } },
});

const LedgerItem = {
  type: "object",
  required: ["id", "at", "label", "amountMinor", "currency", "kind"],
  properties: {
    id: { type: "string" }, at: { type: "string" }, label: { type: "string" },
    amountMinor: { type: "integer" }, currency: { type: "string" }, kind: { type: "string" },
  },
} as const;

const InvoiceItem = {
  type: "object",
  required: ["id", "at", "amountMinor", "currency", "state"],
  properties: {
    id: { type: "string" }, at: { type: "string" }, amountMinor: { type: "integer" },
    currency: { type: "string" }, state: { type: "string" },
  },
} as const;

const SubscriptionItem = {
  type: "object",
  required: ["id", "planId", "planName", "priceMinor", "currency", "state", "renewsAt", "cancelAt"],
  properties: {
    id: { type: "string" }, planId: { type: "string" }, planName: { type: "string" },
    priceMinor: { type: "integer" }, currency: { type: "string" }, state: { type: "string" },
    renewsAt: { type: ["string", "null"] }, cancelAt: { type: ["string", "null"] },
  },
} as const;

const PaymentMethodItem = {
  type: "object",
  required: ["id", "provider", "brand", "last4", "isDefault"],
  properties: {
    id: { type: "string" }, provider: { type: "string" }, brand: { type: "string" },
    last4: { type: "string" }, expMonth: { type: ["integer", "null"] },
    expYear: { type: ["integer", "null"] }, isDefault: { type: "boolean" },
  },
} as const;

const TopupSchema = z.object({
  amountMinor: z.number().int(),
  currency: z.string().max(3).optional(),
});
const SubscribeSchema = z.object({ planId: z.string().min(1).max(40) });
const PaymentMethodSchema = z.object({
  provider: z.string().min(1).max(40),
  brand: z.string().min(1).max(40),
  last4: z.string().min(4).max(4),
  expMonth: z.number().int().min(1).max(12).optional(),
  expYear: z.number().int().min(2000).max(2100).optional(),
});
const RedeemSchema = z.object({ code: z.string().min(4).max(100) });

export function registerBillingRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const auth = requireAuth(databaseUrl);

  const resolveWorkspace = async (
    req: import("fastify").FastifyRequest,
    reply: import("fastify").FastifyReply,
  ) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) {
      err(reply, 503, "not_configured", "Database is not configured.");
      return null;
    }
    const explicit = (req.query as { workspaceId?: string })?.workspaceId;
    if (explicit) {
      const role = await requireMember(db, explicit, req.authUser.id);
      if (!role) {
        err(reply, 404, "not_found", "Workspace not found.");
        return null;
      }
      return { db, workspaceId: explicit, actor: req.authUser.email, role };
    }
    const rows = await db
      .select({ workspace: workspaces, role: workspaceMembers.role })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
      .where(eq(workspaceMembers.userId, req.authUser.id))
      .orderBy(desc(workspaces.createdAt))
      .limit(1);
    const ws = rows[0]?.workspace;
    if (!ws) {
      err(reply, 404, "not_found", "No workspace found.");
      return null;
    }
    return { db, workspaceId: ws.id, actor: req.authUser.email, role: rows[0]?.role ?? "member" };
  };

  /** Money-moving mutations are owner/admin only (reads stay member). */
  const requireBillingAdmin = (
    reply: import("fastify").FastifyReply,
    role: string,
  ): boolean => {
    if (role !== "owner" && role !== "admin") {
      err(reply, 404, "not_found", "Workspace not found.");
      return false;
    }
    return true;
  };

  const billingError = (reply: import("fastify").FastifyReply, e: unknown) => {
    if (e instanceof BillingError) {
      const status = e.code === "insufficient_credits" ? 402 : e.code === "not_found" ? 404 : e.code === "conflict" ? 409 : 400;
      return err(reply, status, e.code, e.message);
    }
    throw e;
  };

  app.get(
    "/v1/billing/ledger",
    { preHandler: auth, schema: { response: { 200: ListOut(LedgerItem), ...errorResponses } } },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      const rows = await listLedger(ctx.db, ctx.workspaceId);
      return reply.send({
        items: rows.map((r) => ({
          id: r.id, at: r.createdAt.toISOString(), label: r.label,
          amountMinor: r.amountMinor, currency: r.currency, kind: r.kind,
        })),
        nextCursor: null, hasMore: false, total: rows.length,
      });
    },
  );

  app.get(
    "/v1/billing/invoices",
    { preHandler: auth, schema: { response: { 200: ListOut(InvoiceItem), ...errorResponses } } },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      const rows = await listInvoices(ctx.db, ctx.workspaceId);
      return reply.send({
        items: rows.map((r) => ({
          id: r.id, at: r.createdAt.toISOString(), amountMinor: r.amountMinor,
          currency: r.currency, state: r.state,
        })),
        nextCursor: null, hasMore: false, total: rows.length,
      });
    },
  );

  app.post(
    "/v1/billing/topup",
    {
      preHandler: auth,
      schema: {
        body: jsonSchema(TopupSchema),
        response: {
          200: {
            type: "object",
            required: ["status", "invoiceId", "sessionId", "provider"],
            properties: {
              status: { type: "string" }, invoiceId: { type: "string" },
              sessionId: { type: "string" }, provider: { type: "string" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      if (!requireBillingAdmin(reply, ctx.role)) return;
      const parsed = TopupSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "amountMinor is required.");
      try {
        const { invoice, session } = await startTopup(ctx.db, { workspaceId: ctx.workspaceId, actor: ctx.actor, ...parsed.data });
        return reply.send({ status: session.status, invoiceId: invoice.id, sessionId: session.sessionId, provider: session.provider });
      } catch (e) {
        return billingError(reply, e);
      }
    },
  );

  app.get(
    "/v1/billing/subscriptions",
    {
      preHandler: auth,
      schema: {
        response: { 200: { type: "array", items: SubscriptionItem }, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      const rows = await listSubscriptions(ctx.db, ctx.workspaceId);
      return reply.send(rows.map((r) => ({
        id: r.id,
        planId: r.planId,
        planName: planById(r.planId)?.name ?? r.planId,
        priceMinor: r.priceMinor,
        currency: r.currency,
        state: r.state,
        renewsAt: r.renewsAt?.toISOString() ?? null,
        cancelAt: r.cancelAt?.toISOString() ?? null,
      })));
    },
  );

  app.post(
    "/v1/billing/subscriptions",
    {
      preHandler: auth,
      schema: {
        body: jsonSchema(SubscribeSchema),
        response: {
          200: {
            type: "object",
            required: ["status", "invoiceId", "sessionId", "provider", "subscriptionId"],
            properties: {
              status: { type: "string" }, invoiceId: { type: "string" },
              sessionId: { type: "string" }, provider: { type: "string" },
              subscriptionId: { type: "string" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      if (!requireBillingAdmin(reply, ctx.role)) return;
      const parsed = SubscribeSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "planId is required.");
      try {
        const { subscription, invoice, session } = await startSubscription(ctx.db, {
          workspaceId: ctx.workspaceId, actor: ctx.actor, planId: parsed.data.planId,
        });
        return reply.send({
          status: session.status, invoiceId: invoice.id,
          sessionId: session.sessionId, provider: session.provider,
          subscriptionId: subscription.id,
        });
      } catch (e) {
        return billingError(reply, e);
      }
    },
  );

  app.delete(
    "/v1/billing/subscriptions/:id",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["cancelled"],
            properties: { cancelled: { type: "boolean" } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      const { id } = req.params as { id: string };
      if (!requireBillingAdmin(reply, ctx.role)) return;
      const ok = await cancelSubscription(ctx.db, { workspaceId: ctx.workspaceId, subscriptionId: id, actor: ctx.actor });
      if (!ok) return err(reply, 404, "not_found", "Subscription not found.");
      return reply.send({ cancelled: true });
    },
  );

  app.get(
    "/v1/billing/payment-methods",
    {
      preHandler: auth,
      schema: {
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: { items: { type: "array", items: PaymentMethodItem } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      const rows = await listPaymentMethods(ctx.db, ctx.workspaceId);
      return reply.send({
        items: rows.map((r) => ({
          id: r.id, provider: r.provider, brand: r.brand, last4: r.last4,
          expMonth: r.expMonth ?? null, expYear: r.expYear ?? null, isDefault: r.isDefault,
        })),
      });
    },
  );

  app.post(
    "/v1/billing/payment-methods",
    {
      preHandler: auth,
      schema: {
        body: jsonSchema(PaymentMethodSchema),
        response: { 201: PaymentMethodItem, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      if (!requireBillingAdmin(reply, ctx.role)) return;
      const parsed = PaymentMethodSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "provider, brand, and last4 (4 digits) are required. Never send full card numbers.");
      try {
        const row = await addPaymentMethod(ctx.db, { workspaceId: ctx.workspaceId, actor: ctx.actor, ...parsed.data });
        return reply.status(201).send({
          id: row.id, provider: row.provider, brand: row.brand, last4: row.last4,
          expMonth: row.expMonth ?? null, expYear: row.expYear ?? null, isDefault: row.isDefault,
        });
      } catch (e) {
        return billingError(reply, e);
      }
    },
  );

  app.post(
    "/v1/redeem",
    {
      preHandler: auth,
      schema: {
        body: jsonSchema(RedeemSchema),
        response: {
          200: {
            type: "object",
            required: ["creditedMinor", "balanceMinor"],
            properties: { creditedMinor: { type: "integer" }, balanceMinor: { type: "integer" } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      if (!requireBillingAdmin(reply, ctx.role)) return;
      const parsed = RedeemSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "code is required.");
      try {
        const result = await redeemCode(ctx.db, { workspaceId: ctx.workspaceId, actor: ctx.actor, code: parsed.data.code });
        return reply.send(result);
      } catch (e) {
        return billingError(reply, e);
      }
    },
  );

  app.get(
    "/v1/billing/reconcile",
    {
      preHandler: auth,
      schema: {
        response: {
          200: {
            type: "object",
            required: ["workspaceId", "balanced", "creditsBalanceMinor", "heldMinor", "discrepancies"],
            properties: {
              workspaceId: { type: "string" }, balanced: { type: "boolean" },
              creditsBalanceMinor: { type: "integer" }, heldMinor: { type: "integer" },
              discrepancies: { type: "array", items: { type: "string" } },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      return reply.send(await reconcile(ctx.db, ctx.workspaceId));
    },
  );

  app.post(
    "/v1/billing/webhooks/:provider",
    {
      schema: {
        params: { type: "object", required: ["provider"], properties: { provider: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["status"],
            properties: {
              status: { type: "string" }, outcome: { type: "string" }, reason: { type: "string" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { provider } = req.params as { provider: string };
      if (provider !== "test-mode") {
        return err(reply, 404, "not_found", "Unknown webhook provider.");
      }
      if (!isWebhookSecretConfigured()) {
        return err(reply, 503, "not_configured", "Webhook secret is not configured.");
      }
      const rawBody = (req as unknown as { rawBody?: string }).rawBody ?? JSON.stringify(req.body ?? {});
      const signature = String(req.headers["x-webhook-signature"] ?? "");
      const payment = getPaymentProvider();
      if (!payment.verifyWebhook(rawBody, signature)) {
        return err(reply, 401, "invalid_signature", "Webhook signature verification failed.");
      }
      const payload = req.body as WebhookPayload;
      if (!payload?.id || !payload?.type) {
        return err(reply, 400, "validation_error", "Webhook payload needs id and type.");
      }
      const result = await processWebhook(db, provider, payload);
      return reply.send(
        result.status === "deferred"
          ? { status: result.status, reason: result.reason }
          : result.status === "deduped"
            ? { status: result.status }
            : { status: result.status, outcome: result.outcome },
      );
    },
  );
}
