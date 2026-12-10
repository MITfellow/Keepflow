import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { devTokenPreHandler } from "../auth/devTokenAuth.js";
import { ArchiveError } from "../catalog/archive.js";
import {
  ListingError,
  assertMember,
  assertWriteRole,
} from "../catalog/devListings.js";
import { LifecycleError } from "../catalog/lifecycle.js";
import {
  ReleaseError,
  listOrgReleases,
  listReleaseEvents,
  listSigningKeys,
  registerSigningKey,
  revokeSigningKey,
  submitRelease,
  type OrgReleaseEvent,
  type SubmitReleaseResult,
} from "../catalog/releases.js";
import type { SignatureEnvelope } from "../catalog/signing.js";
import {
  UploadError,
  completeUploadBytes,
  createUploadSession,
  deleteUploadFiles,
  getUpload,
  putPart,
  type UploadDetail,
  type UploadSessionRow,
} from "../catalog/uploads.js";
import { PackageValidationError } from "../catalog/validate.js";

/**
 * Developer Portal release routes (D3, /dev/v1): org signing keys,
 * resumable ZIP uploads, signed release submission, and the release
 * event stream (SSE). Same envelope as devAgents: problem+json
 * handler errors (no Fastify body schemas, so Zod failures return
 * 422 problem+json), session-cookie auth via requireAuth, and
 * Idempotency-Key honored on POST/PUT through a process-local Map
 * (24h TTL, capped at 1000 entries — same local design as D1/D2).
 *
 * Part uploads are raw bodies: dedicated buffer content-type parsers
 * are registered for application/octet-stream and
 * application/x-agentstore-part, and the PUT route raises the body
 * limit to 9 MiB (parts are at most 8 MiB). The SSE route validates
 * membership + release ownership BEFORE hijacking the reply, then
 * replays stored events, polls for new ones, heartbeats, and closes
 * shortly after release.stored has been delivered.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EnvelopeSchema = z.object({
  keyId: z.string().min(1).max(200),
  alg: z.string().min(1).max(32),
  sig: z.string().min(1).max(10_000),
});
const CreateSigningKeySchema = z.object({
  label: z.string().min(1).max(120),
  publicKeyPem: z.string().min(1).max(10_000),
});
const CreateUploadSchema = z.object({
  filename: z.string().min(1).max(500),
  totalSize: z.number().int().positive(),
  partSize: z.number().int().positive().optional(),
});
const CompleteUploadSchema = z.object({
  envelope: EnvelopeSchema.optional(),
});
const SubmitReleaseSchema = z.object({
  manifest: z.unknown().optional(),
  uploadId: z.string().max(200).optional(),
  envelope: EnvelopeSchema.optional(),
});

/* ------------------------------ helpers ---------------------------- */
type ExecResult = { status: number; payload: unknown; headers?: Record<string, string> };

const TITLES: Record<number, string> = {
  400: "Bad request",
  401: "Authentication required",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  413: "Payload too large",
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
  if (err instanceof ReleaseError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof UploadError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ListingError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ArchiveError) {
    return problemResult(422, err.code, err.message, [
      { path: "archive", issue: err.code, message: err.message },
    ]);
  }
  if (err instanceof PackageValidationError) {
    return problemResult(
      422,
      "validation_failed",
      "The listing did not pass validation. Fix the fields below and try again.",
      err.issues.map((i) => ({ path: i.path, issue: i.code, message: i.message })),
    );
  }
  if (err instanceof LifecycleError) return problemResult(409, "invalid_transition", err.message);
  console.error(JSON.stringify({ msg: "dev releases handler error", error: String(err).slice(0, 200) }));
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

function sessionPayload(row: UploadSessionRow): Record<string, unknown> {
  return {
    id: row.id,
    uploadId: row.id,
    organizationId: row.organizationId,
    createdBy: row.createdBy,
    filename: row.filename,
    totalSize: Number(row.totalSize),
    partSize: row.partSize,
    status: row.status,
    expiresAt: row.expiresAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function uploadPayload(detail: UploadDetail): Record<string, unknown> {
  return {
    ...sessionPayload(detail),
    parts: detail.parts.map((p) => ({
      partNumber: p.partNumber,
      sha256: p.sha256,
      size: Number(p.size),
    })),
  };
}

function releaseResult(result: SubmitReleaseResult): ExecResult {
  return { status: result.status === "unchanged" ? 200 : 201, payload: result };
}

function toEnvelope(raw: z.infer<typeof EnvelopeSchema> | undefined): SignatureEnvelope | null {
  if (!raw) return null;
  return raw as unknown as SignatureEnvelope;
}

function bodyBuffer(body: unknown): Buffer {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === "string") return Buffer.from(body);
  return Buffer.alloc(0);
}

export function registerDevReleasesRoutes(
  app: FastifyInstance,
  databaseUrl: string | undefined,
): void {
  const auth = requireAuth(databaseUrl);
  const tokenDb = getDb(databaseUrl);
  const tokenPre = tokenDb ? devTokenPreHandler(tokenDb) : async () => {};

  // Raw part bodies: buffer parsers for the two binary content types
  // clients use. Guarded so a second registration in the same process
  // (tests build many apps, each its own instance) stays safe.
  for (const contentType of ["application/octet-stream", "application/x-agentstore-part"]) {
    try {
      app.addContentTypeParser(contentType, { parseAs: "buffer" }, (_req, body, done) => {
        done(null, body);
      });
    } catch {
      // Parser already registered on this instance; keep the existing one.
    }
  }

  // Idempotency: key -> stored response (process-local, 24h TTL, cap 1000).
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

  function actorOf(req: FastifyRequest): { id: string; email: string } | ExecResult {
    if (!req.authUser) return problemResult(401, "unauthorized", "Sign in required.");
    return { id: req.authUser.id, email: req.authUser.email };
  }

  function orgIdOf(req: FastifyRequest): string | null {
    const orgId = (req.params as { orgId?: string }).orgId ?? "";
    return UUID_RE.test(orgId) ? orgId : null;
  }

  async function requireWrite(db: Db, orgId: string, actorId: string): Promise<void> {
    const member = await assertMember(db, orgId, actorId);
    assertWriteRole(member);
  }

  async function submitFromUpload(
    db: Db,
    orgId: string,
    actorId: string,
    uploadId: string,
    envelope: SignatureEnvelope | null,
  ): Promise<ExecResult> {
    const bytes = await completeUploadBytes(db, { orgId, uploadId });
    try {
      const result = await submitRelease(db, {
        orgId,
        actorId,
        source: { bytes },
        envelope,
      });
      return releaseResult(result);
    } finally {
      await deleteUploadFiles(uploadId).catch(() => undefined);
    }
  }

  /* --------------------------- signing keys --------------------------- */

  app.post(
    "/dev/v1/organizations/:orgId/signing-keys",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateSigningKeySchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A label and public key are required.");
        const key = await registerSigningKey(db, {
          orgId,
          actorId: actor.id,
          label: parsed.data.label,
          publicKeyPem: parsed.data.publicKeyPem,
        });
        return { status: 201, payload: key };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/signing-keys",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listSigningKeys(db, orgId, actor.id);
        return { status: 200, payload: { items } };
      });
    },
  );

  app.delete(
    "/dev/v1/organizations/:orgId/signing-keys/:id",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const id = (req.params as { id?: string }).id ?? "";
        if (!UUID_RE.test(id)) return problemResult(404, "not_found", "Signing key not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const revoked = await revokeSigningKey(db, { orgId, actorId: actor.id, id });
        return { status: 200, payload: revoked };
      });
    },
  );

  /* --------------------------- uploads --------------------------- */

  app.post(
    "/dev/v1/organizations/:orgId/uploads",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateUploadSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A filename and totalSize are required.");
        const session = await createUploadSession(db, {
          orgId,
          actorId: actor.id,
          filename: parsed.data.filename,
          totalSize: parsed.data.totalSize,
          partSize: parsed.data.partSize,
        });
        return { status: 201, payload: sessionPayload(session) };
      });
    },
  );

  app.put(
    "/dev/v1/organizations/:orgId/uploads/:uploadId/parts/:partNumber",
    { preHandler: [tokenPre, auth], bodyLimit: 9 * 1024 * 1024 },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        await requireWrite(db, orgId, actor.id);
        const uploadId = (req.params as { uploadId?: string }).uploadId ?? "";
        const partNumber = Number((req.params as { partNumber?: string }).partNumber ?? "");
        const stored = await putPart(db, {
          orgId,
          uploadId,
          partNumber,
          bytes: bodyBuffer(req.body),
        });
        return { status: 200, payload: stored };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/uploads/:uploadId",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        await assertMember(db, orgId, actor.id);
        const uploadId = (req.params as { uploadId?: string }).uploadId ?? "";
        const detail = await getUpload(db, orgId, uploadId);
        return { status: 200, payload: uploadPayload(detail) };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/uploads/:uploadId/complete",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CompleteUploadSchema.safeParse(req.body ?? {});
        if (!parsed.success) return validationResult(parsed.error, "A signature envelope is required.");
        await requireWrite(db, orgId, actor.id);
        const uploadId = (req.params as { uploadId?: string }).uploadId ?? "";
        return submitFromUpload(db, orgId, actor.id, uploadId, toEnvelope(parsed.data.envelope));
      });
    },
  );

  /* --------------------------- releases --------------------------- */

  app.post(
    "/dev/v1/organizations/:orgId/releases",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = SubmitReleaseSchema.safeParse(req.body ?? {});
        if (!parsed.success) return validationResult(parsed.error, "A manifest or uploadId is required.");
        await requireWrite(db, orgId, actor.id);
        const envelope = toEnvelope(parsed.data.envelope);
        if (parsed.data.uploadId) {
          return submitFromUpload(db, orgId, actor.id, parsed.data.uploadId, envelope);
        }
        if (parsed.data.manifest !== undefined) {
          const result = await submitRelease(db, {
            orgId,
            actorId: actor.id,
            source: { manifestRaw: parsed.data.manifest },
            envelope,
          });
          return releaseResult(result);
        }
        return problemResult(422, "validation_failed", "A manifest or uploadId is required.", [
          { path: "manifest", issue: "source_missing", message: "provide manifest or uploadId" },
        ]);
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/releases",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listOrgReleases(db, orgId, actor.id);
        return { status: 200, payload: { items } };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/releases/:releaseId/events",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      const actor = actorOf(req);
      if ("status" in actor) return sendExec(reply, actor);
      const orgId = orgIdOf(req);
      if (!orgId) return sendExec(reply, problemResult(404, "not_found", "Organization not found."));
      const releaseId = (req.params as { releaseId?: string }).releaseId ?? "";
      if (!UUID_RE.test(releaseId)) {
        return sendExec(reply, problemResult(404, "not_found", "Release not found."));
      }
      const db = dbOr503();
      if ("status" in db) return sendExec(reply, db);

      // Membership + ownership BEFORE hijack: failures stay problem+json.
      let initial: OrgReleaseEvent[];
      try {
        initial = await listReleaseEvents(db, orgId, actor.id, releaseId);
      } catch (err) {
        return sendExec(reply, problemFromError(err));
      }

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });

      const cursorHeader = req.headers["last-event-id"];
      const cursor = typeof cursorHeader === "string" && cursorHeader.length > 0 ? cursorHeader : null;

      let ended = false;
      let lastSentId: string | null = null;
      let storedSeen = initial.some((e) => e.eventType === "release.stored");

      const sendEvent = (event: OrgReleaseEvent): void => {
        try {
          raw.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
        } catch {
          // Socket gone; the close handler finishes cleanup.
        }
        lastSentId = event.id;
        if (event.eventType === "release.stored") storedSeen = true;
      };

      let replay = initial;
      if (cursor) {
        const idx = initial.findIndex((e) => e.id === cursor);
        replay = idx >= 0 ? initial.slice(idx + 1) : initial;
        lastSentId = cursor;
      }
      for (const event of replay) sendEvent(event);

      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
      let closeTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (): void => {
        if (ended) return;
        ended = true;
        if (pollTimer) clearInterval(pollTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (closeTimer) clearTimeout(closeTimer);
        pollTimer = null;
        heartbeatTimer = null;
        closeTimer = null;
        try {
          raw.end();
        } catch {
          // Already closed.
        }
      };

      const scheduleFinish = (): void => {
        if (ended || closeTimer) return;
        closeTimer = setTimeout(finish, 500);
        closeTimer.unref?.();
      };

      if (storedSeen) scheduleFinish();

      heartbeatTimer = setInterval(() => {
        if (ended) return;
        try {
          raw.write(": hb\n\n");
        } catch {
          finish();
        }
      }, 15_000);
      heartbeatTimer.unref?.();

      pollTimer = setInterval(() => {
        void (async () => {
          if (ended) return;
          try {
            const events = await listReleaseEvents(db, orgId, actor.id, releaseId);
            if (lastSentId) {
              const idx = events.findIndex((e) => e.id === lastSentId);
              const fresh = idx >= 0 ? events.slice(idx + 1) : [];
              for (const event of fresh) sendEvent(event);
            } else {
              for (const event of events) sendEvent(event);
            }
            if (storedSeen || events.some((e) => e.eventType === "release.stored")) {
              storedSeen = true;
              scheduleFinish();
            }
          } catch (err) {
            console.error(
              JSON.stringify({ msg: "dev releases event stream error", error: String(err).slice(0, 200) }),
            );
            finish();
          }
        })();
      }, 500);
      pollTimer.unref?.();

      req.raw.on("close", finish);
      return undefined;
    },
  );
}
