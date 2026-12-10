import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { PricingModelSchema } from "@agentstore/contracts";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { devTokenPreHandler } from "../auth/devTokenAuth.js";
import { ListingError } from "../catalog/devListings.js";
import {
  PricingError,
  createPromo,
  listPlansForAgent,
  listPromos,
  redeemPromo,
  upsertPlan,
  type PricingPlanRow,
  type PromoCodeRow,
} from "../pricing/pricing.js";

/**
 * Developer Portal pricing routes (D8, /dev/v1) — mirror of the
 * devStudio envelope: problem+json handler errors (no Fastify body
 * schemas, so Zod failures return 422 problem+json), session-cookie
 * auth via requireAuth, and Idempotency-Key honored on mutations
 * through a process-local Map (24h TTL, capped at 1000 entries —
 * same local design as D1–D4).
 *
 * Registration is exported only (coordinator wires this into
 * apps/api/src/index.ts; see the D8 handoff wiring note):
 *   registerDevPricingRoutes(app, { databaseUrl })
 * A plain databaseUrl string is also accepted for symmetry with the
 * other dev route registrars.
 *
 * Parallel-safety: this file must not touch db/schema.ts, index.ts,
 * or catalog/service.ts. The storefront price override in
 * getAgentDetail is coordinator work (one line, using
 * computeEffectivePrice(currentPlan) from pricing/pricing.ts).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CreatePlanSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  model: PricingModelSchema,
  amountMinor: z.number().int().nonnegative().nullable().optional(),
  currency: z.string().nullable().optional(),
  displayText: z.string().min(1).max(200),
  trialRunCount: z.number().int().min(0).max(10).optional(),
  maxCostPerRunMinor: z.number().int().nonnegative().nullable().optional(),
  effectiveAt: z.string().min(1).optional(),
});
const CreatePromoSchema = z.object({
  code: z.string().trim().min(4).max(64),
  kind: z.enum(["percent_off", "amount_off_minor"]),
  value: z.number().int().min(1),
  maxRedemptions: z.number().int().min(1).nullable().optional(),
  expiresAt: z.string().min(1).optional(),
});
const RedeemPromoSchema = z.object({
  code: z.string().trim().min(1).max(64),
  workspaceId: z.string().trim().min(1).max(200),
  baseAmountMinor: z.number().int().nonnegative().optional(),
});

/* ------------------------------ helpers ---------------------------- */
type ExecResult = { status: number; payload: unknown };

const TITLES: Record<number, string> = {
  400: "Bad request",
  401: "Authentication required",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  422: "Validation failed",
  429: "Too many requests",
  500: "Internal error",
  503: "Dependency unavailable",
};

function problemResult(
  status: number,
  code: string,
  detail: string,
  fields?: Array<{ path: string; issue?: string; message: string }>,
): ExecResult {
  return {
    status,
    payload: {
      type: `https://docs.agentstore.dev/problems/${code}`,
      title: TITLES[status] ?? "Error",
      status,
      code,
      detail,
      docsUrl: `https://docs.agentstore.dev/errors/${code}`,
      ...(fields ? { fields } : {}),
    },
  };
}

function problemFromError(err: unknown): ExecResult {
  if (err instanceof PricingError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ListingError) return problemResult(err.status, err.code, err.message, err.fields);
  console.error(JSON.stringify({ msg: "dev pricing handler error", error: String(err).slice(0, 200) }));
  return problemResult(500, "server_error", "Something went wrong. Please try again.");
}

function validationResult(err: z.ZodError, fallback: string): ExecResult {
  return problemResult(
    422,
    "validation_failed",
    fallback,
    err.issues.map((i) => ({
      path: i.path.length ? i.path.join(".") : "body",
      message: i.message,
    })),
  );
}

function planView(row: PricingPlanRow, agentSlug?: string): Record<string, unknown> {
  return {
    id: row.id,
    organizationId: row.organizationId,
    agentId: row.agentId,
    ...(agentSlug ? { agentSlug } : {}),
    name: row.name,
    model: row.model,
    amountMinor: row.amountMinor,
    currency: row.currency,
    displayText: row.displayText,
    trialRunCount: row.trialRunCount,
    maxCostPerRunMinor: row.maxCostPerRunMinor,
    effectiveAt: row.effectiveAt.toISOString(),
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

function promoView(row: PromoCodeRow, codeOnce?: string): Record<string, unknown> {
  return {
    id: row.id,
    organizationId: row.organizationId,
    ...(codeOnce ? { code: codeOnce } : {}),
    kind: row.kind,
    value: row.value,
    maxRedemptions: row.maxRedemptions,
    redeemedCount: row.redeemedCount,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

export function registerDevPricingRoutes(
  app: FastifyInstance,
  optsOrDatabaseUrl: string | { databaseUrl?: string } | undefined,
): void {
  const databaseUrl =
    typeof optsOrDatabaseUrl === "string" ? optsOrDatabaseUrl : optsOrDatabaseUrl?.databaseUrl;
  const auth = requireAuth(databaseUrl);
  const tokenDb = getDb(databaseUrl);
  const tokenPre = tokenDb ? devTokenPreHandler(tokenDb) : async () => {};

  // Idempotency: key -> stored response (process-local, 24h TTL, cap 1000).
  const IDEM_TTL_MS = 24 * 60 * 60 * 1000;
  const IDEM_CAP = 1000;
  const idem = new Map<string, { bodyHash: string; result: ExecResult; storedAt: number }>();

  function sendExec(reply: FastifyReply, result: ExecResult, replayed = false) {
    if (replayed) reply.header("idempotency-replayed", "true");
    return reply
      .type(result.status >= 400 ? "application/problem+json" : "application/json; charset=utf-8")
      .status(result.status)
      .send(result.payload);
  }

  async function runGuarded(execute: () => Promise<ExecResult>): Promise<ExecResult> {
    try {
      return await execute();
    } catch (err) {
      return problemFromError(err);
    }
  }

  async function handle(
    req: FastifyRequest,
    reply: FastifyReply,
    execute: () => Promise<ExecResult>,
  ): Promise<unknown> {
    const rawKey = req.headers["idempotency-key"];
    const key = typeof rawKey === "string" && rawKey.length > 0 && rawKey.length <= 200 ? rawKey : null;
    if (!key) return sendExec(reply, await runGuarded(execute));
    const mapKey = `${req.method} ${req.url.split("?")[0] ?? req.url} ${req.authUser?.id ?? "anon"} ${key}`;
    const rawBody = (req as unknown as { rawBody?: string }).rawBody;
    const bodyText = typeof rawBody === "string" && rawBody ? rawBody : JSON.stringify(req.body ?? null);
    const bodyHash = createHash("sha256").update(bodyText).digest("hex");
    const hit = idem.get(mapKey);
    if (hit && Date.now() - hit.storedAt < IDEM_TTL_MS) {
      if (hit.bodyHash !== bodyHash) {
        return sendExec(
          reply,
          problemResult(409, "idempotency_conflict", "This Idempotency-Key was already used with a different request body."),
        );
      }
      return sendExec(reply, hit.result, true);
    }
    if (hit) idem.delete(mapKey);
    const result = await runGuarded(execute);
    if (result.status < 500) {
      if (idem.size >= IDEM_CAP) {
        const first = idem.keys().next().value;
        if (first) idem.delete(first);
      }
      idem.set(mapKey, { bodyHash, result, storedAt: Date.now() });
    }
    return sendExec(reply, result);
  }

  function dbOr503(): Db | ExecResult {
    const db = getDb(databaseUrl);
    if (!db) return problemResult(503, "not_configured", "Database is not configured.");
    return db;
  }

  function actorOf(req: FastifyRequest): { id: string; email: string } | ExecResult {
    if (!req.authUser) return problemResult(401, "unauthorized", "Sign in required.");
    return { id: req.authUser.id, email: req.authUser.email };
  }

  function orgIdOf(req: FastifyRequest): string | null {
    const orgId = (req.params as { orgId?: string }).orgId ?? "";
    return UUID_RE.test(orgId) ? orgId : null;
  }

  function slugOf(req: FastifyRequest): string {
    return (req.params as { slug?: string }).slug ?? "";
  }

  /* ------------------------------ agent pricing ------------------------------ */

  app.post(
    "/dev/v1/organizations/:orgId/agents/:slug/pricing",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreatePlanSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "The pricing fields are invalid.");
        const row = await upsertPlan(db, {
          orgId,
          actorId: actor.id,
          agentSlug: slugOf(req),
          plan: parsed.data,
        });
        return { status: 201, payload: planView(row, slugOf(req)) };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/agents/:slug/pricing",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const slug = slugOf(req);
        const { plans, current } = await listPlansForAgent(db, {
          orgId,
          actorId: actor.id,
          agentSlug: slug,
        });
        return {
          status: 200,
          payload: {
            plans: plans.map((p) => planView(p, slug)),
            current: current ? planView(current, slug) : null,
          },
        };
      });
    },
  );

  /* ------------------------------ promo codes ------------------------------ */

  app.post(
    "/dev/v1/organizations/:orgId/promo-codes",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreatePromoSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "The promo code fields are invalid.");
        const created = await createPromo(db, {
          orgId,
          actorId: actor.id,
          code: parsed.data.code,
          kind: parsed.data.kind,
          value: parsed.data.value,
          maxRedemptions: parsed.data.maxRedemptions ?? null,
          expiresAt: parsed.data.expiresAt,
        });
        return { status: 201, payload: promoView(created.promo, created.code) };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/promo-codes",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const rows = await listPromos(db, { orgId, actorId: actor.id });
        return { status: 200, payload: { items: rows.map((r) => promoView(r)) } };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/promo-codes/redeem",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = RedeemPromoSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A promo code and workspace id are required.");
        const result = await redeemPromo(db, {
          orgId,
          actorId: actor.id,
          code: parsed.data.code,
          workspaceId: parsed.data.workspaceId,
          baseAmountMinor: parsed.data.baseAmountMinor,
        });
        return {
          status: 200,
          payload: {
            applied: result.applied,
            alreadyRedeemed: result.alreadyRedeemed,
            promoId: result.promoId,
            kind: result.kind,
            value: result.value,
            ...(result.amountMinorAfter !== undefined
              ? { amountMinorAfter: result.amountMinorAfter }
              : {}),
          },
        };
      });
    },
  );
}
