import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { devTokenPreHandler } from "../auth/devTokenAuth.js";
import { SsrfError, type Resolver } from "../gateway/egress.js";
import { ListingError } from "../catalog/devListings.js";
import { ReviewGateError, requireReviewer, verifyAssertion } from "../catalog/reviewGate.js";
import { PlaygroundError } from "../catalog/playground.js";
import {
  EngagementError,
  createEndpoint,
  createRunShare,
  createSupportThread,
  createTestDelivery,
  deleteEndpoint,
  deliverPendingWebhooks,
  listEndpoints,
  listReportsForReviewer,
  listThreadMessagesForConsumer,
  listThreadMessagesForOrg,
  listThreadsForOrg,
  postConsumerMessage,
  postPublisherMessage,
  REPORT_STATUSES,
  respondToReview,
  resolveRunShare,
  revokeRunShare,
  setReportStatus,
  submitReport,
  webhookDeliveries,
  type WebhookFetchFn,
} from "../engagement/service.js";
import { eq } from "drizzle-orm";

/**
 * Developer Portal engagement routes (D11): consumer reports +
 * reviewer triage, publisher review responses, support threads,
 * consent-based run sharing, and outbound webhooks. Same envelope
 * as devStudio/devReview: problem+json handler errors (no Fastify
 * body schemas, so Zod failures return 422 problem+json), session
 * auth via requireAuth (devTokenPreHandler mounted first, mirroring
 * devStudio — engagement routes are session-only until a token scope
 * is registered for them), and Idempotency-Key honored on mutations
 * through a process-local Map (24h TTL, capped at 1000 entries).
 *
 * Reviewer gate (D13 follow-up): reads vs mutations are asymmetric,
 * mirroring the devReview decisions pattern — GET
 * /dev/v1/review/reports is session + requireReviewer only (queue
 * visibility), while PATCH /dev/v1/review/reports/:reportId also
 * requires a fresh WebAuthn assertion (verifyAssertion, single-use
 * challenge) before any status change. Missing/invalid assertions
 * fail 403 hardware_key_invalid; non-reviewers fail earlier at
 * requireReviewer with 403 reviewer_not_enrolled.
 *
 * opts.webhookResolver / opts.webhookFetchFn are test seams (default
 * undefined = real pinned egress); production wiring passes neither.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ReportBodySchema = z.object({
  reason: z.string().min(1).max(500),
  details: z.string().max(4000).optional(),
  version: z.string().max(64).nullable().optional(),
});
const ReportStatusSchema = z.object({ status: z.enum(REPORT_STATUSES) });
const ReviewResponseSchema = z.object({ body: z.string().min(1).max(2000) });
const CreateThreadSchema = z.object({
  agentSlug: z.string().min(1).max(120),
  subject: z.string().min(1).max(200),
});
const MessageBodySchema = z.object({ body: z.string().min(1).max(4000) });
const CreateShareSchema = z.object({
  organizationId: z.string().uuid(),
  scope: z.enum(["summary", "full"]).optional(),
  expiresInDays: z.number().int().min(1).max(30).optional(),
});
const RevokeShareSchema = z.object({ shareId: z.string().uuid() });
const CreateEndpointSchema = z.object({
  url: z.string().min(1).max(2048),
  events: z.array(z.string().min(1).max(120)).max(50).optional(),
});

type ExecResult = { status: number; payload: unknown; headers?: Record<string, string> };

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
  if (err instanceof EngagementError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ReviewGateError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ListingError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof PlaygroundError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof SsrfError) {
    return problemResult(422, "ssrf_blocked", err.message, [
      { path: "url", issue: "ssrf_blocked", message: err.message },
    ]);
  }
  console.error(JSON.stringify({ msg: "dev engagement handler error", error: String(err).slice(0, 200) }));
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

export interface DevEngagementOptions {
  databaseUrl?: string;
  oidcConfigured?: boolean;
  webhookResolver?: Resolver;
  webhookFetchFn?: WebhookFetchFn;
}

// Registration guard: the flow test registers routes with injected
// webhook deps on a buildApp() instance whose plugin later registers
// the same routes centrally (on an encapsulated child instance, so an
// identity WeakSet is not enough) — a process-global sentinel on the
// first route makes the second registration a no-op. First wins.
const engagementRegisteredSentinels = new Set<string>();

export function registerDevEngagementRoutes(
  app: FastifyInstance,
  opts: DevEngagementOptions = {},
): void {
  const sentinel = "POST /v1/agents/:slug/reports";
  if (engagementRegisteredSentinels.has(sentinel)) return;
  engagementRegisteredSentinels.add(sentinel);
  const databaseUrl = opts.databaseUrl;
  const auth = requireAuth(databaseUrl);
  const tokenDb = getDb(databaseUrl);
  const tokenPre = tokenDb ? devTokenPreHandler(tokenDb) : async () => {};
  const rpId = process.env.REVIEW_RP_ID?.trim() || "localhost";

  const IDEM_TTL_MS = 24 * 60 * 60 * 1000;
  const IDEM_CAP = 1000;
  const idem = new Map<string, { bodyHash: string; result: ExecResult; storedAt: number }>();

  function sendExec(reply: FastifyReply, result: ExecResult, replayed = false) {
    if (result.headers) {
      for (const [name, value] of Object.entries(result.headers)) reply.header(name, value);
    }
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

  function actorOf(req: FastifyRequest): { id: string; email: string; role: string } | ExecResult {
    if (!req.authUser) return problemResult(401, "unauthorized", "Sign in required.");
    return { id: req.authUser.id, email: req.authUser.email, role: req.authUser.role };
  }

  function orgIdOf(req: FastifyRequest): string | null {
    const orgId = (req.params as { orgId?: string }).orgId ?? "";
    return UUID_RE.test(orgId) ? orgId : null;
  }

  function paramOf(req: FastifyRequest, key: string): string {
    return (req.params as Record<string, string | undefined>)[key] ?? "";
  }

  /* ------------------------------- reports ------------------------------- */

  /**
   * Verify the WebAuthn assertion in body.assertion for a reports
   * mutation (same contract as devReview verifyBodyAssertion).
   * Missing/malformed assertions are 403 hardware_key_invalid —
   * never a softer code that would let a session-only reviewer
   * through. Returns the verified credential id for audit context.
   */
  async function verifyReportAssertion(
    db: Db,
    req: FastifyRequest,
    userId: string,
  ): Promise<string> {
    const body =
      req.body !== null && typeof req.body === "object" && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const assertion = body["assertion"];
    if (!assertion || typeof assertion !== "object" || Array.isArray(assertion)) {
      throw new ReviewGateError(403, "hardware_key_invalid", "Hardware signature is invalid.");
    }
    const a = assertion as Record<string, unknown>;
    const credentialId = a["credentialId"];
    const authenticatorData = (a["authenticatorData"] ?? a["authenticatorDataB64u"]) as unknown;
    const clientDataJSON = (a["clientDataJSON"] ?? a["clientDataJSONB64u"]) as unknown;
    const signature = (a["signature"] ?? a["signatureB64u"]) as unknown;
    const challenge = a["challenge"];
    if (
      typeof credentialId !== "string" ||
      typeof authenticatorData !== "string" ||
      typeof clientDataJSON !== "string" ||
      typeof signature !== "string"
    ) {
      throw new ReviewGateError(403, "hardware_key_invalid", "Hardware signature is invalid.");
    }
    const verified = await verifyAssertion(db, {
      userId,
      credentialId,
      authenticatorDataB64u: authenticatorData,
      clientDataJSONB64u: clientDataJSON,
      signatureB64u: signature,
      challenge: typeof challenge === "string" ? challenge : undefined,
      rpId,
    });
    return verified.credentialId;
  }

  app.post(
    "/v1/agents/:slug/reports",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = ReportBodySchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A reason is required.");
        const report = await submitReport(db, {
          userId: actor.id,
          slug: paramOf(req, "slug"),
          reason: parsed.data.reason,
          details: parsed.data.details,
          version: parsed.data.version ?? null,
        });
        return { status: 201, payload: report };
      });
    },
  );

  // Queue read: session + requireReviewer only (no assertion) so the
  // reviewer queue stays visible; mutations below step up. Same
  // asymmetry as devReview decisions (reads session-gated, mutations
  // hardware-gated).
  app.get(
    "/dev/v1/review/reports",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        await requireReviewer(db, { userId: actor.id, oidcConfigured: opts.oidcConfigured ?? false });
        const status = (req.query as { status?: string }).status;
        const items = await listReportsForReviewer(db, { status });
        return { status: 200, payload: { items } };
      });
    },
  );

  app.patch(
    "/dev/v1/review/reports/:reportId",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        await requireReviewer(db, { userId: actor.id, oidcConfigured: opts.oidcConfigured ?? false });
        const parsed = ReportStatusSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A valid status is required.");
        const reportId = paramOf(req, "reportId");
        if (!UUID_RE.test(reportId)) return problemResult(404, "not_found", "Report not found.");
        // Mutation step-up: a fresh WebAuthn assertion is required
        // before any status change (403 hardware_key_invalid when
        // missing/invalid), mirroring devReview decision mutations.
        const credentialId = await verifyReportAssertion(db, req, actor.id);
        const report = await setReportStatus(db, {
          actorId: actor.id,
          reportId,
          status: parsed.data.status,
          resolvedContext: { credentialId },
        });
        return { status: 200, payload: report };
      });
    },
  );

  /* --------------------------- review responses --------------------------- */

  app.post(
    "/dev/v1/reviews/:reviewId/response",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = ReviewResponseSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A response body is required.");
        const reviewId = paramOf(req, "reviewId");
        if (!UUID_RE.test(reviewId)) return problemResult(404, "not_found", "Review not found.");
        const response = await respondToReview(db, {
          actorId: actor.id,
          reviewId,
          body: parsed.data.body,
        });
        return { status: 201, payload: response };
      });
    },
  );

  /* ------------------------------- support ------------------------------- */

  app.post(
    "/dev/v1/support/threads",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateThreadSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "An agent slug and subject are required.");
        const thread = await createSupportThread(db, {
          userId: actor.id,
          agentSlug: parsed.data.agentSlug,
          subject: parsed.data.subject,
        });
        return { status: 201, payload: thread };
      });
    },
  );

  app.post(
    "/dev/v1/support/threads/:threadId/messages",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = MessageBodySchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A message body is required.");
        const threadId = paramOf(req, "threadId");
        if (!UUID_RE.test(threadId)) return problemResult(404, "not_found", "Thread not found.");
        const message = await postConsumerMessage(db, {
          userId: actor.id,
          threadId,
          body: parsed.data.body,
        });
        return { status: 201, payload: message };
      });
    },
  );

  app.get(
    "/dev/v1/support/threads/:threadId/messages",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const threadId = paramOf(req, "threadId");
        if (!UUID_RE.test(threadId)) return problemResult(404, "not_found", "Thread not found.");
        const result = await listThreadMessagesForConsumer(db, { userId: actor.id, threadId });
        return { status: 200, payload: { thread: result.thread, items: result.items } };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/support/threads",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listThreadsForOrg(db, { orgId, userId: actor.id });
        return { status: 200, payload: { items } };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/support/threads/:threadId/messages",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const threadId = paramOf(req, "threadId");
        if (!UUID_RE.test(threadId)) return problemResult(404, "not_found", "Thread not found.");
        const result = await listThreadMessagesForOrg(db, { orgId, userId: actor.id, threadId });
        return { status: 200, payload: { thread: result.thread, items: result.items } };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/support/threads/:threadId/messages",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = MessageBodySchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A message body is required.");
        const threadId = paramOf(req, "threadId");
        if (!UUID_RE.test(threadId)) return problemResult(404, "not_found", "Thread not found.");
        const message = await postPublisherMessage(db, {
          orgId,
          actorId: actor.id,
          threadId,
          body: parsed.data.body,
        });
        return { status: 201, payload: message };
      });
    },
  );

  /* ------------------------------ run shares ------------------------------ */

  app.post(
    "/v1/runs/:runId/share",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateShareSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "An organizationId is required.");
        const runId = paramOf(req, "runId");
        if (!UUID_RE.test(runId)) return problemResult(404, "not_found", "Run not found.");
        const share = await createRunShare(db, {
          userId: actor.id,
          runId,
          orgId: parsed.data.organizationId,
          scope: parsed.data.scope,
          expiresInDays: parsed.data.expiresInDays,
        });
        return { status: 201, payload: share };
      });
    },
  );

  app.post(
    "/v1/runs/:runId/share/revoke",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = RevokeShareSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A shareId is required.");
        const runId = paramOf(req, "runId");
        if (!UUID_RE.test(runId)) return problemResult(404, "not_found", "Run not found.");
        const revoked = await revokeRunShare(db, {
          userId: actor.id,
          runId,
          shareId: parsed.data.shareId,
        });
        return { status: 200, payload: revoked };
      });
    },
  );

  // Public shared-run view: no auth by design (the token is the
  // credential). Unknown/revoked/expired tokens all answer the same
  // generic 404. Deliberately NOT behind the idempotency cache: a
  // replayed response must never outlive a revocation.
  app.get("/dev/v1/support/shared/:token", async (req, reply) => {
    const result = await runGuarded(async () => {
      const db = dbOr503();
      if ("status" in db) return db;
      const view = await resolveRunShare(db, { token: paramOf(req, "token") });
      if (!view) return problemResult(404, "not_found", "This shared link is not available.");
      return { status: 200, payload: view };
    });
    return sendExec(reply, result);
  });

  /* ------------------------------- webhooks ------------------------------- */

  app.post(
    "/dev/v1/organizations/:orgId/webhooks",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateEndpointSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A webhook URL is required.");
        const endpoint = await createEndpoint(db, {
          orgId,
          actorId: actor.id,
          url: parsed.data.url,
          events: parsed.data.events,
          resolver: opts.webhookResolver,
        });
        return { status: 201, payload: endpoint };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/webhooks",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listEndpoints(db, { orgId, userId: actor.id });
        return { status: 200, payload: { items } };
      });
    },
  );

  app.delete(
    "/dev/v1/organizations/:orgId/webhooks/:endpointId",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const endpointId = paramOf(req, "endpointId");
        if (!UUID_RE.test(endpointId)) return problemResult(404, "not_found", "Webhook endpoint not found.");
        const result = await deleteEndpoint(db, { orgId, actorId: actor.id, endpointId });
        return { status: 200, payload: result };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/webhooks/:endpointId/test",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const endpointId = paramOf(req, "endpointId");
        if (!UUID_RE.test(endpointId)) return problemResult(404, "not_found", "Webhook endpoint not found.");
        const delivery = await createTestDelivery(db, { orgId, actorId: actor.id, endpointId });
        const attempt = await deliverPendingWebhooks(db, {
          limit: 1,
          deliveryId: delivery.id,
          fetchFn: opts.webhookFetchFn,
          resolver: opts.webhookResolver,
        });
        const rows = await db
          .select()
          .from(webhookDeliveries)
          .where(eq(webhookDeliveries.id, delivery.id));
        const final = rows[0] ?? delivery;
        return {
          status: 200,
          payload: {
            deliveryId: final.id,
            status: final.status,
            attempts: final.attempts,
            nextAttemptAt:
              final.nextAttemptAt instanceof Date
                ? final.nextAttemptAt.toISOString()
                : final.nextAttemptAt,
            lastError: final.lastError,
            attempted: attempt.attempted,
          },
        };
      });
    },
  );
}
