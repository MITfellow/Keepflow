import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { recordAudit } from "../audit.js";
import { users } from "../db/schema.js";
import {
  ListingError,
  createNewVersion,
} from "../catalog/devListings.js";
import {
  ReviewGateError,
  makeChallenge,
  provisionReviewer,
  registerCredential,
  requireReviewer,
  verifyAssertion,
  type ReviewerAccessRow,
} from "../catalog/reviewGate.js";
import {
  ReviewError,
  addPublisherMessage,
  addReviewerMessage,
  decide,
  decideAppeal,
  guardrailCheck,
  issueStrike,
  listAppealsForReviewer,
  listDecisionsForAgent,
  listStrikesForOrg,
  queueList,
  revoke,
  rolloutPause,
  rolloutSet,
  rollback,
  submitAppeal,
  takedown,
} from "../catalog/reviewDecisions.js";
import { LifecycleError } from "../catalog/lifecycle.js";

/**
 * Review Console routes (D6, /dev/v1): hardware-key-gated reviewer
 * decisions, staged rollout, rollback/revoke/takedown, strikes and
 * appeals, plus the publisher-side decision thread / strike list /
 * new-version write. Same envelope as devStudio/devEvals:
 * problem+json errors, session-cookie auth via requireAuth, and
 * Idempotency-Key honored on mutations through a process-local Map
 * (24h TTL, capped at 1000 entries).
 *
 * Gate order on every reviewer mutation: session (requireAuth) ->
 * requireReviewer (enrollment + SSO rules) -> WebAuthn assertion
 * (verifyAssertion, single-use challenge) -> service tier/gate checks.
 * Missing/invalid assertions fail 403 hardware_key_invalid.
 *
 * Reports: there is no consumer reports table in schema.ts, so the
 * review reports endpoints are deliberately NOT registered here
 * (would be a fake surface). Recorded as an unresolved follow-up.
 *
 * Bootstrap: POST /internal/reviewers is the only provisioning path
 * (admin session, users.role = "admin"); it is a local/bootstrap
 * endpoint, not the production IdP sync.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  if (err instanceof ReviewGateError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ReviewError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ListingError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof LifecycleError) return problemResult(409, "invalid_transition", err.message);
  console.error(JSON.stringify({ msg: "dev review handler error", error: String(err).slice(0, 200) }));
  return problemResult(500, "server_error", "Something went wrong. Please try again.");
}

export interface DevReviewOptions {
  oidcConfigured?: boolean;
  rpId?: string;
}

export function registerDevReviewRoutes(
  app: FastifyInstance,
  databaseUrl: string | undefined,
  opts: DevReviewOptions = {},
): void {
  const auth = requireAuth(databaseUrl);
  const oidcConfigured = opts.oidcConfigured ?? false;
  const rpId = opts.rpId ?? process.env.REVIEW_RP_ID?.trim() ?? "localhost";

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

  function bodyOf(req: FastifyRequest): Record<string, unknown> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new ReviewError(422, "validation_failed", "Request body must be a JSON object.");
    }
    return body;
  }

  function strField(body: Record<string, unknown>, key: string): string | undefined {
    const v = body[key];
    return typeof v === "string" ? v : undefined;
  }

  async function reviewerGate(db: Db, userId: string): Promise<ReviewerAccessRow> {
    return requireReviewer(db, { userId, oidcConfigured });
  }

  /**
   * Verify the WebAuthn assertion in body.assertion. Missing/malformed
   * assertions are 403 hardware_key_invalid (never a softer code that
   * would let a session-only reviewer through).
   */
  async function verifyBodyAssertion(db: Db, req: FastifyRequest, userId: string): Promise<void> {
    const body = bodyOf(req);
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
    await verifyAssertion(db, {
      userId,
      credentialId,
      authenticatorDataB64u: authenticatorData,
      clientDataJSONB64u: clientDataJSON,
      signatureB64u: signature,
      challenge: typeof challenge === "string" ? challenge : undefined,
      rpId,
    });
  }

  function param(req: FastifyRequest, name: string): string {
    return (req.params as Record<string, string | undefined>)[name] ?? "";
  }

  /* --------------------------- bootstrap --------------------------- */

  app.post(
    "/dev/v1/internal/reviewers",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        if (actor.role !== "admin") {
          throw new ReviewError(403, "forbidden", "Only an admin can provision reviewer access.");
        }
        const db = dbOr503();
        if ("status" in db) return db;
        const body = bodyOf(req);
        const email = strField(body, "email");
        const tier = strField(body, "tier");
        if (!email || (tier !== "standard" && tier !== "senior")) {
          throw new ReviewError(422, "validation_failed", "email and tier (standard|senior) are required.", [
            { path: "email", issue: "email_required", message: "email is required" },
            { path: "tier", issue: "tier_invalid", message: "tier must be standard or senior" },
          ]);
        }
        const userRows = await db.select().from(users).where(eq(users.email, email));
        const user = userRows[0];
        if (!user) throw new ReviewError(404, "not_found", "User not found.");
        const access = await provisionReviewer(db, {
          userId: user.id,
          tier,
          ssoSubject: strField(body, "ssoSubject") ?? null,
        });
        await recordAudit(db, {
          actor: actor.id,
          action: "reviewer.provisioned",
          target: "user",
          inputSummary: { reviewerUserId: user.id, tier },
          result: "ok",
        });
        return {
          status: 201,
          payload: {
            userId: access.userId,
            tier: access.tier,
            ssoSubject: access.ssoSubject,
            enabled: access.enabled,
          },
        };
      });
    },
  );

  /* --------------------------- gate ceremony --------------------------- */

  app.post(
    "/dev/v1/review/challenge",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const challenge = makeChallenge(actor.id);
        return { status: 200, payload: { challenge, rpId } };
      });
    },
  );

  app.post(
    "/dev/v1/review/credentials",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const body = bodyOf(req);
        const attestation = strField(body, "attestationObjectB64u") ?? strField(body, "attestationObject");
        if (!attestation) {
          throw new ReviewGateError(403, "hardware_key_invalid", "Hardware signature is invalid.");
        }
        const result = await registerCredential(db, {
          userId: actor.id,
          attestationObjectB64u: attestation,
          label: strField(body, "label") ?? null,
          rpId,
        });
        return { status: 201, payload: result };
      });
    },
  );

  /* ------------------------------ queue ------------------------------ */

  app.get(
    "/dev/v1/review/queue",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        await reviewerGate(db, actor.id);
        const items = await queueList(db, actor.id);
        return { status: 200, payload: { items } };
      });
    },
  );

  /* ------------------------------ decisions ------------------------------ */

  app.post(
    "/dev/v1/review/decisions/:versionId",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const versionId = param(req, "versionId");
        if (!UUID_RE.test(versionId)) return problemResult(404, "not_found", "Version not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const access = await reviewerGate(db, actor.id);
        await verifyBodyAssertion(db, req, actor.id);
        const body = bodyOf(req);
        const result = await decide(db, {
          reviewer: actor.id,
          access,
          versionId,
          decision: strField(body, "decision") ?? "",
          publicMessage: strField(body, "publicMessage"),
          internalNotes: strField(body, "internalNotes"),
          scheduledAt: strField(body, "scheduledAt") ?? null,
        });
        return { status: 200, payload: result };
      });
    },
  );

  app.post(
    "/dev/v1/review/decisions/:decisionId/messages",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const decisionId = param(req, "decisionId");
        if (!UUID_RE.test(decisionId)) return problemResult(404, "not_found", "Decision not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        await reviewerGate(db, actor.id);
        await verifyBodyAssertion(db, req, actor.id);
        const body = bodyOf(req);
        const message = await addReviewerMessage(db, {
          reviewerId: actor.id,
          decisionId,
          body: strField(body, "body") ?? "",
        });
        return { status: 201, payload: message };
      });
    },
  );

  /* ------------------------------ appeals (reviewer) ------------------------------ */

  app.get(
    "/dev/v1/review/appeals",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        await reviewerGate(db, actor.id);
        const items = await listAppealsForReviewer(db, actor.id);
        return { status: 200, payload: { items } };
      });
    },
  );

  app.post(
    "/dev/v1/review/appeals/:appealId/decide",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const appealId = param(req, "appealId");
        if (!UUID_RE.test(appealId)) return problemResult(404, "not_found", "Appeal not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const access = await reviewerGate(db, actor.id);
        await verifyBodyAssertion(db, req, actor.id);
        const body = bodyOf(req);
        const result = await decideAppeal(db, {
          access,
          reviewer: actor.id,
          appealId,
          outcome: strField(body, "outcome") ?? "",
          decisionMessage: strField(body, "decisionMessage"),
        });
        return { status: 200, payload: result };
      });
    },
  );

  /* ------------------------------ strikes (reviewer) ------------------------------ */

  app.post(
    "/dev/v1/review/organizations/:orgId/strikes",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = param(req, "orgId");
        if (!UUID_RE.test(orgId)) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const access = await reviewerGate(db, actor.id);
        await verifyBodyAssertion(db, req, actor.id);
        const body = bodyOf(req);
        const strike = await issueStrike(db, {
          access,
          reviewer: actor.id,
          organizationId: orgId,
          agentSlug: strField(body, "agentSlug") ?? null,
          reason: strField(body, "reason") ?? "",
        });
        return { status: 201, payload: strike };
      });
    },
  );

  /* ------------------------------ rollout ------------------------------ */

  app.post(
    "/dev/v1/review/releases/:versionId/rollout",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const versionId = param(req, "versionId");
        if (!UUID_RE.test(versionId)) return problemResult(404, "not_found", "Version not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const access = await reviewerGate(db, actor.id);
        await verifyBodyAssertion(db, req, actor.id);
        const body = bodyOf(req);
        const percent = body["percent"];
        if (typeof percent !== "number") {
          throw new ReviewError(422, "validation_failed", "percent is required.", [
            { path: "percent", issue: "percent_required", message: "percent must be a number" },
          ]);
        }
        const result = await rolloutSet(db, { access, reviewer: actor.id, versionId, percent });
        return { status: 200, payload: result };
      });
    },
  );

  const rolloutPauseHandler = async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const versionId = param(req, "versionId");
      if (!UUID_RE.test(versionId)) return problemResult(404, "not_found", "Version not found.");
      const db = dbOr503();
      if ("status" in db) return db;
      const access = await reviewerGate(db, actor.id);
      await verifyBodyAssertion(db, req, actor.id);
      const body = bodyOf(req);
      const result = await rolloutPause(db, {
        access,
        reviewer: actor.id,
        versionId,
        reason: strField(body, "reason"),
      });
      return { status: 200, payload: result };
    });
  };
  app.post("/dev/v1/review/releases/:versionId/rollout/pause", { preHandler: auth }, rolloutPauseHandler);
  app.post("/dev/v1/review/releases/:versionId/rollout:pause", { preHandler: auth }, rolloutPauseHandler);

  app.post(
    "/dev/v1/review/releases/:versionId/rollout/guardrail-check",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const versionId = param(req, "versionId");
        if (!UUID_RE.test(versionId)) return problemResult(404, "not_found", "Version not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const access = await reviewerGate(db, actor.id);
        await verifyBodyAssertion(db, req, actor.id);
        const result = await guardrailCheck(db, { access, reviewer: actor.id, versionId });
        return { status: 200, payload: result };
      });
    },
  );

  /* ----------------------- rollback / revoke / takedown ----------------------- */

  app.post(
    "/dev/v1/review/agents/:slug/rollback",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const access = await reviewerGate(db, actor.id);
        await verifyBodyAssertion(db, req, actor.id);
        const body = bodyOf(req);
        const result = await rollback(db, {
          access,
          reviewer: actor.id,
          slug: param(req, "slug"),
          toVersion: strField(body, "toVersion") ?? "",
        });
        return { status: 200, payload: result };
      });
    },
  );

  const makeSlugAction = (
    action: "revoke" | "takedown",
  ) => async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    return handle(req, reply, async () => {
      const actor = actorOf(req);
      if ("status" in actor) return actor;
      const db = dbOr503();
      if ("status" in db) return db;
      const access = await reviewerGate(db, actor.id);
      await verifyBodyAssertion(db, req, actor.id);
      const body = bodyOf(req);
      const fn = action === "revoke" ? revoke : takedown;
      const result = await fn(db, {
        access,
        reviewer: actor.id,
        slug: param(req, "slug"),
        reason: strField(body, "reason") ?? "",
      });
      return { status: 200, payload: result };
    });
  };
  app.post("/dev/v1/review/agents/:slug/revoke", { preHandler: auth }, makeSlugAction("revoke"));
  app.post("/dev/v1/review/agents/:slug/takedown", { preHandler: auth }, makeSlugAction("takedown"));

  /* ------------------------------ publisher side ------------------------------ */

  app.get(
    "/dev/v1/organizations/:orgId/agents/:slug/review-decisions",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = param(req, "orgId");
        if (!UUID_RE.test(orgId)) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listDecisionsForAgent(db, {
          orgId,
          actorId: actor.id,
          slug: param(req, "slug"),
        });
        return { status: 200, payload: { items } };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/agents/:slug/review-decisions/:decisionId/messages",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = param(req, "orgId");
        const decisionId = param(req, "decisionId");
        if (!UUID_RE.test(orgId) || !UUID_RE.test(decisionId)) {
          return problemResult(404, "not_found", "Decision not found.");
        }
        const db = dbOr503();
        if ("status" in db) return db;
        const body = bodyOf(req);
        const message = await addPublisherMessage(db, {
          orgId,
          actorId: actor.id,
          decisionId,
          body: strField(body, "body") ?? "",
        });
        return { status: 201, payload: message };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/strikes/:strikeId/appeals",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = param(req, "orgId");
        const strikeId = param(req, "strikeId");
        if (!UUID_RE.test(orgId) || !UUID_RE.test(strikeId)) {
          return problemResult(404, "not_found", "Strike not found.");
        }
        const db = dbOr503();
        if ("status" in db) return db;
        const body = bodyOf(req);
        const appeal = await submitAppeal(db, {
          orgId,
          actorId: actor.id,
          strikeId,
          body: strField(body, "body") ?? "",
        });
        return { status: 201, payload: appeal };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/agents/:slug/strikes",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = param(req, "orgId");
        if (!UUID_RE.test(orgId)) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listStrikesForOrg(db, {
          orgId,
          actorId: actor.id,
          slug: param(req, "slug"),
        });
        return { status: 200, payload: { items } };
      });
    },
  );

  // New draft version (changes-requested loop): lives here rather than
  // in devAgents.ts because the D6 slice owns this route file.
  app.post(
    "/dev/v1/organizations/:orgId/agents/:slug/versions",
    { preHandler: auth },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = param(req, "orgId");
        if (!UUID_RE.test(orgId)) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const body = bodyOf(req);
        const version = strField(body, "version") ?? "";
        if (!version) {
          throw new ReviewError(422, "validation_failed", "version is required.", [
            { path: "version", issue: "version_required", message: "version is required" },
          ]);
        }
        const created = await createNewVersion(db, {
          orgId,
          actorId: actor.id,
          slug: param(req, "slug"),
          newVersion: version,
        });
        return { status: 201, payload: created };
      });
    },
  );
}
