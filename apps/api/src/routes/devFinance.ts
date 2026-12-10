import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { devTokenPreHandler } from "../auth/devTokenAuth.js";
import { ListingError } from "../catalog/devListings.js";
import {
  FinanceError,
  TEST_MODE_PAYOUT_LABEL,
  assertFinanceRole,
  createHold,
  finalizeStatement,
  generateStatement,
  getKybStatus,
  getStatement,
  listDisputes,
  listEarnings,
  listHolds,
  listPayouts,
  listStatements,
  openDispute,
  reconcileFinance,
  releaseHold,
  requestPayout,
  resolveDispute,
  type FinanceDisputeRow,
  type FinanceHoldRow,
  type PayoutRow,
  type PublisherStatementRow,
} from "../finance/service.js";

/**
 * Developer Portal finance routes (D9, /dev/v1) — mirror of the
 * devStudio/devPricing envelope: problem+json handler errors (no
 * Fastify body schemas, so Zod failures return 422 problem+json),
 * session-cookie auth via requireAuth (+ scoped dev API tokens), and
 * Idempotency-Key honored on mutations through a process-local Map
 * (24h TTL, capped at 1000 entries — same local design as D1–D8).
 * Membership/role checks live in finance/service.ts.
 *
 * Registration is exported only (coordinator wires this into
 * apps/api/src/index.ts; see the D9 handoff wiring note):
 *   registerDevFinanceRoutes(app, { databaseUrl })
 * A plain databaseUrl string is also accepted for symmetry with the
 * other dev route registrars.
 *
 * Parallel-safety: this file must not touch db/schema.ts, index.ts,
 * or catalog/service.ts.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const CreateStatementSchema = z.object({
  period: z.string().regex(PERIOD_RE),
  currency: z.string().regex(/^[A-Z]{3}$/).default("USD"),
});
const CreatePayoutSchema = z.object({
  statementId: z.string().min(1).max(64),
});
const CreateHoldSchema = z.object({
  amountMinor: z.number().int().positive(),
  reason: z.string().trim().min(1).max(500),
});
const CreateDisputeSchema = z.object({
  kind: z.enum(["refund", "chargeback", "payout_failure"]),
  amountMinor: z.number().int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/).default("USD"),
  statementId: z.string().min(1).max(64).optional(),
  payoutId: z.string().min(1).max(64).optional(),
  reason: z.string().trim().max(500).optional().default(""),
});
const ResolveDisputeSchema = z.object({
  outcome: z.enum(["resolved", "rejected"]),
  note: z.string().trim().max(500).optional().default(""),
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
  if (err instanceof FinanceError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ListingError) return problemResult(err.status, err.code, err.message, err.fields);
  console.error(JSON.stringify({ msg: "dev finance handler error", error: String(err).slice(0, 200) }));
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

function statementView(row: PublisherStatementRow): Record<string, unknown> {
  return {
    id: row.id,
    organizationId: row.organizationId,
    period: row.period,
    currency: row.currency,
    grossMinor: row.grossMinor,
    feeMinor: row.feeMinor,
    netMinor: row.netMinor,
    status: row.status,
    document: row.document,
    generatedBy: row.generatedBy,
    createdAt: row.createdAt.toISOString(),
    finalizedAt: row.finalizedAt ? row.finalizedAt.toISOString() : null,
  };
}

function payoutView(row: PayoutRow): Record<string, unknown> {
  return {
    id: row.id,
    statementId: row.statementId,
    organizationId: row.organizationId,
    amountMinor: row.amountMinor,
    currency: row.currency,
    provider: row.provider,
    providerLabel: row.provider === "test_mode" ? TEST_MODE_PAYOUT_LABEL : row.provider,
    status: row.status,
    providerRef: row.providerRef,
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
    paidAt: row.paidAt ? row.paidAt.toISOString() : null,
  };
}

function disputeView(row: FinanceDisputeRow): Record<string, unknown> {
  return {
    id: row.id,
    organizationId: row.organizationId,
    statementId: row.statementId,
    payoutId: row.payoutId,
    kind: row.kind,
    amountMinor: row.amountMinor,
    currency: row.currency,
    status: row.status,
    resolutionNote: row.resolutionNote,
    reversalTxId: row.reversalTxId,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
  };
}

function holdView(row: FinanceHoldRow): Record<string, unknown> {
  return {
    id: row.id,
    organizationId: row.organizationId,
    amountMinor: row.amountMinor,
    reason: row.reason,
    active: row.active,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    releasedAt: row.releasedAt ? row.releasedAt.toISOString() : null,
  };
}

export function registerDevFinanceRoutes(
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

  function paramIdOf(req: FastifyRequest, name: string): string | null {
    const value = (req.params as Record<string, string | undefined>)[name] ?? "";
    return UUID_RE.test(value) ? value : null;
  }

  const base = "/dev/v1/organizations/:orgId/finance";

  /* ------------------------------ earnings ------------------------------ */

  app.get(
    `${base}/earnings`,
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const rawPeriods = (req.query as { periods?: string } | undefined)?.periods;
        const periods = rawPeriods ? Number(rawPeriods) : 6;
        const items = await listEarnings(db, orgId, actor.id, Number.isFinite(periods) ? periods : 6);
        return { status: 200, payload: { items } };
      });
    },
  );

  /* ------------------------------ statements ------------------------------ */

  app.get(`${base}/statements`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const rows = await listStatements(db, orgId, actor.id);
      return { status: 200, payload: { items: rows.map(statementView) } };
    });
  });

  app.get(`${base}/statements/:statementId`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const statementId = paramIdOf(req, "statementId");
      if (!statementId) return problemResult(404, "not_found", "Statement not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const row = await getStatement(db, orgId, actor.id, statementId);
      return { status: 200, payload: statementView(row) };
    });
  });

  app.post(`${base}/statements`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const parsed = CreateStatementSchema.safeParse(req.body);
      if (!parsed.success) return validationResult(parsed.error, "period (YYYY-MM) is required.");
      const { statement, alreadyGenerated } = await generateStatement(db, {
        orgId,
        actorId: actor.id,
        period: parsed.data.period,
        currency: parsed.data.currency,
      });
      return {
        status: alreadyGenerated ? 200 : 201,
        payload: { ...statementView(statement), alreadyGenerated },
      };
    });
  });

  app.post(`${base}/statements/:statementId/finalize`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const statementId = paramIdOf(req, "statementId");
      if (!statementId) return problemResult(404, "not_found", "Statement not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const row = await finalizeStatement(db, { orgId, actorId: actor.id, statementId });
      return { status: 200, payload: statementView(row) };
    });
  });

  /* ------------------------------ payouts ------------------------------ */

  app.get(`${base}/payouts`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const rows = await listPayouts(db, orgId, actor.id);
      return { status: 200, payload: { items: rows.map(payoutView) } };
    });
  });

  app.post(`${base}/payouts`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const parsed = CreatePayoutSchema.safeParse(req.body);
      if (!parsed.success) return validationResult(parsed.error, "statementId is required.");
      if (!UUID_RE.test(parsed.data.statementId)) {
        return problemResult(404, "not_found", "Statement not found.");
      }
      const { payout, alreadyExists } = await requestPayout(db, {
        orgId,
        actorId: actor.id,
        statementId: parsed.data.statementId,
      });
      return {
        status: alreadyExists ? 200 : 201,
        payload: { ...payoutView(payout), alreadyExists },
      };
    });
  });

  /* ------------------------------ reconciliation + KYB ------------------------------ */

  app.get(`${base}/reconciliation`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      await assertFinanceRole(db, orgId, actor.id);
      const report = await reconcileFinance(db, orgId);
      return { status: 200, payload: report };
    });
  });

  app.get(`${base}/kyb-status`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const status = await getKybStatus(db, orgId, actor.id);
      return { status: 200, payload: status };
    });
  });

  /* ------------------------------ holds ------------------------------ */

  app.get(`${base}/holds`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const rows = await listHolds(db, { orgId, actorId: actor.id });
      return { status: 200, payload: { items: rows.map(holdView) } };
    });
  });

  app.post(`${base}/holds`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const parsed = CreateHoldSchema.safeParse(req.body);
      if (!parsed.success) return validationResult(parsed.error, "amountMinor and reason are required.");
      const row = await createHold(db, {
        orgId,
        actorId: actor.id,
        amountMinor: parsed.data.amountMinor,
        reason: parsed.data.reason,
      });
      return { status: 201, payload: holdView(row) };
    });
  });

  app.delete(`${base}/holds/:holdId`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const holdId = paramIdOf(req, "holdId");
      if (!holdId) return problemResult(404, "not_found", "Hold not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const { hold } = await releaseHold(db, { orgId, actorId: actor.id, holdId });
      return { status: 200, payload: { released: true, hold: holdView(hold) } };
    });
  });

  /* ------------------------------ disputes (D9 completion) ------------------------------ */

  app.post(`${base}/disputes`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const parsed = CreateDisputeSchema.safeParse(req.body);
      if (!parsed.success) {
        return validationResult(parsed.error, "kind, amountMinor, and currency are required.");
      }
      if (parsed.data.statementId && !UUID_RE.test(parsed.data.statementId)) {
        return problemResult(404, "not_found", "Statement not found.");
      }
      if (parsed.data.payoutId && !UUID_RE.test(parsed.data.payoutId)) {
        return problemResult(404, "not_found", "Payout not found.");
      }
      const row = await openDispute(db, {
        orgId,
        actorId: actor.id,
        kind: parsed.data.kind,
        amountMinor: parsed.data.amountMinor,
        currency: parsed.data.currency,
        statementId: parsed.data.statementId ?? null,
        payoutId: parsed.data.payoutId ?? null,
        reason: parsed.data.reason,
      });
      return { status: 201, payload: disputeView(row) };
    });
  });

  app.get(`${base}/disputes`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const rows = await listDisputes(db, orgId, actor.id);
      return { status: 200, payload: { items: rows.map(disputeView) } };
    });
  });

  app.post(`${base}/disputes/:disputeId/resolve`, { preHandler: [tokenPre, auth] }, async (req, reply) => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const orgId = orgIdOf(req);
      if (!orgId) return problemResult(404, "not_found", "Organization not found.");
      const disputeId = paramIdOf(req, "disputeId");
      if (!disputeId) return problemResult(404, "not_found", "Dispute not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const parsed = ResolveDisputeSchema.safeParse(req.body);
      if (!parsed.success) return validationResult(parsed.error, "outcome must be resolved or rejected.");
      const row = await resolveDispute(db, {
        orgId,
        actorId: actor.id,
        disputeId,
        outcome: parsed.data.outcome,
        note: parsed.data.note,
      });
      return { status: 200, payload: disputeView(row) };
    });
  });
}
