import { createHash } from "node:crypto";
import { resolveTxt as dnsResolveTxt } from "node:dns/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import {
  OrgError,
  acceptAgreement,
  acceptInvitation,
  addDomain,
  addMember,
  changeMemberRole,
  createOrganization,
  getOrganization,
  inviteMember,
  listAgreements,
  listDomains,
  listInvitations,
  listMembers,
  listMyMemberships,
  normalizeCountry,
  removeMember,
  revokeInvitation,
  updateOrganization,
  verifyDomain,
  type OrgDomainRow,
  type OrgRow,
} from "../orgs/service.js";

/**
 * Developer Portal organization routes (D1 core, /dev/v1).
 *
 * Conventions (docs/portal/04-dev-api.md): problem+json errors,
 * Idempotency-Key honored on POST/PATCH (in-process Map, 24h TTL,
 * capped at 1000 entries per handler instance — process-local by
 * design for D1; a shared store is a later milestone), ETag/If-Match on
 * organization reads/patches, cursor pagination on lists.
 *
 * Auth uses the existing session-cookie preHandler (req.authUser);
 * unauthenticated calls therefore keep the platform legacy 401
 * envelope from requireAuth, while handler-level errors on this
 * surface are problem+json. No Fastify body schemas are declared, so
 * validation failures reach the handlers and return 422 problem+json
 * instead of the global legacy 400 envelope.
 *
 * Rate limit: organization creation is capped per user in-process
 * (50/hour) at this layer; the platform auth rate limiter is separate.
 */

const ORG_ROLE_VALUES = [
  "owner",
  "admin",
  "developer",
  "analyst",
  "support",
  "billing",
  "readonly",
] as const;
const OrgRoleSchema = z.enum(ORG_ROLE_VALUES);
/** Invitable roles: invitations never grant `owner` (a bearer token
 *  must not be able to confer ownership; direct member-add by an
 *  owner remains the only owner-granting path). */
const InvitableRoleSchema = z.enum([
  "admin",
  "developer",
  "analyst",
  "support",
  "billing",
  "readonly",
]);
const CountrySchema = z.string().length(2);

const CreateOrgSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z.string().regex(/^[a-z0-9-]{2,60}$/).optional(),
  countryRegion: CountrySchema.optional(),
  country: CountrySchema.optional(),
  type: z.string().min(1).max(60).optional(),
  description: z.string().max(500).optional(),
});
const UpdateOrgSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  countryRegion: CountrySchema.optional(),
  country: CountrySchema.optional(),
  type: z.string().min(1).max(60).optional(),
  description: z.string().max(500).optional(),
  status: z.enum(["active", "closed"]).optional(),
});
const AddMemberSchema = z.object({
  userId: z.string().uuid(),
  role: OrgRoleSchema.optional().default("readonly"),
});
const InviteSchema = z.object({
  email: z.string().email().max(254),
  role: InvitableRoleSchema.optional().default("readonly"),
});
const AcceptSchema = z.object({
  token: z.string().min(10).max(200),
});
const AddDomainSchema = z.object({
  domain: z.string().min(1).max(253),
});
const ChangeRoleSchema = z.object({
  role: OrgRoleSchema,
});

/* ------------------------- response schemas ------------------------ */
const str = { type: "string" } as const;
const nullableStr = { type: ["string", "null"] } as const;
const ProblemBodySchema = {
  type: "object",
  properties: {
    type: str,
    title: str,
    status: { type: "integer" },
    code: str,
    detail: str,
    docsUrl: str,
    fields: {
      type: "array",
      items: {
        type: "object",
        required: ["path", "message"],
        properties: { path: str, message: str },
      },
    },
    error: {
      type: "object",
      properties: { code: str, message: str },
    },
  },
  additionalProperties: true,
} as const;
const problemResponses = Object.fromEntries(
  [400, 401, 403, 404, 409, 412, 422, 429, 500, 503].map((s) => [s, ProblemBodySchema]),
);
const OrgBodySchema = {
  type: "object",
  required: ["id", "slug", "name", "country", "countryRegion", "type", "status", "verificationState", "version", "createdAt", "updatedAt"],
  properties: {
    id: str,
    slug: str,
    name: str,
    description: nullableStr,
    country: str,
    countryRegion: str,
    type: str,
    status: str,
    verificationState: str,
    version: { type: "integer" },
    createdAt: str,
    updatedAt: str,
    yourRole: str,
    joinedAt: str,
  },
} as const;
const PageOrgSchema = {
  type: "object",
  required: ["items", "nextCursor", "hasMore"],
  properties: {
    items: { type: "array", items: OrgBodySchema },
    nextCursor: nullableStr,
    hasMore: { type: "boolean" },
  },
} as const;
const MemberBodySchema = {
  type: "object",
  required: ["id", "userId", "role", "joinedAt"],
  properties: { id: str, userId: str, email: str, name: str, role: str, joinedAt: str },
} as const;
const PageMemberSchema = {
  type: "object",
  required: ["items", "nextCursor", "hasMore"],
  properties: {
    items: { type: "array", items: MemberBodySchema },
    nextCursor: nullableStr,
    hasMore: { type: "boolean" },
  },
} as const;
const InvitationCreateSchema = {
  type: "object",
  required: ["invitationId", "organizationId", "email", "role", "expiresAt", "token", "emailSent"],
  properties: {
    invitationId: str,
    organizationId: str,
    email: str,
    role: str,
    expiresAt: str,
    token: str,
    emailSent: { type: "boolean" },
  },
} as const;
const InvitationListItemSchema = {
  type: "object",
  required: ["id", "email", "role", "expiresAt", "createdAt"],
  properties: {
    id: str,
    email: str,
    role: str,
    expiresAt: str,
    createdAt: str,
    invitedBy: str,
    acceptedAt: nullableStr,
    revokedAt: nullableStr,
  },
} as const;
const PageInvitationSchema = {
  type: "object",
  required: ["items", "nextCursor", "hasMore"],
  properties: {
    items: { type: "array", items: InvitationListItemSchema },
    nextCursor: nullableStr,
    hasMore: { type: "boolean" },
  },
} as const;
const DomainBodySchema = {
  type: "object",
  required: ["id", "domain", "status", "createdAt"],
  properties: {
    id: str,
    domain: str,
    status: str,
    verificationToken: str,
    txtRecordName: str,
    txtRecordValue: str,
    httpsFilePath: str,
    httpsFileUrl: str,
    verifiedAt: nullableStr,
    createdAt: str,
  },
} as const;
const DomainVerifyBodySchema = {
  type: "object",
  required: ["id", "domain", "status", "state", "createdAt"],
  properties: {
    id: str,
    domain: str,
    status: str,
    state: str,
    failureReason: nullableStr,
    verifiedAt: nullableStr,
    createdAt: str,
  },
} as const;
const AcceptAgreementBodySchema = z.object({
  agreementId: z.string().uuid(),
  typedName: z.string().min(1).max(120),
});
const AgreementAcceptResultSchema = {
  type: "object",
  required: ["agreementId", "kind", "version", "acceptedAt", "alreadyAccepted"],
  properties: {
    agreementId: str,
    kind: str,
    version: str,
    acceptedAt: str,
    alreadyAccepted: { type: "boolean" },
  },
} as const;
const AgreementListItemSchema = {
  type: "object",
  required: ["id", "kind", "version", "status", "accepted"],
  properties: {
    id: str,
    kind: str,
    version: str,
    status: str,
    effectiveAt: nullableStr,
    accepted: { type: "boolean" },
    acceptedAt: nullableStr,
  },
} as const;
const PageAgreementSchema = {
  type: "object",
  required: ["items", "nextCursor", "hasMore"],
  properties: {
    items: { type: "array", items: AgreementListItemSchema },
    nextCursor: nullableStr,
    hasMore: { type: "boolean" },
  },
} as const;
const PageDomainSchema = {
  type: "object",
  required: ["items", "hasMore"],
  properties: {
    items: { type: "array", items: DomainBodySchema },
    nextCursor: nullableStr,
    hasMore: { type: "boolean" },
  },
} as const;

/* ------------------------------ helpers ---------------------------- */
type ExecResult = { status: number; payload: unknown; headers?: Record<string, string> };

const TITLES: Record<number, string> = {
  400: "Bad request",
  401: "Authentication required",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  412: "Precondition failed",
  422: "Validation failed",
  429: "Too many requests",
  500: "Internal error",
  503: "Dependency unavailable",
};

function problemResult(
  status: number,
  code: string,
  detail: string,
  fields?: Array<{ path: string; message: string }>,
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function orgToApi(org: OrgRow, yourRole?: string, joinedAt?: Date) {
  return {
    id: org.id,
    slug: org.slug,
    name: org.name,
    description: org.description ?? null,
    country: org.countryRegion,
    countryRegion: org.countryRegion,
    type: org.type,
    status: org.status,
    verificationState: org.verificationState,
    version: org.version,
    createdAt: org.createdAt.toISOString(),
    updatedAt: org.updatedAt.toISOString(),
    ...(yourRole ? { yourRole } : {}),
    ...(joinedAt ? { joinedAt: joinedAt.toISOString() } : {}),
  };
}

function domainToApi(row: OrgDomainRow, includeToken = false) {
  return {
    id: row.id,
    domain: row.domain,
    status: row.status,
    // Challenge instructions (verification module constants): the TXT
    // record to publish and the HTTPS-file alternative. Only returned
    // on creation/resend, alongside the token itself.
    ...(includeToken
      ? {
          verificationToken: row.verificationToken,
          txtRecordName: `_agentstore-verify.${row.domain}`,
          txtRecordValue: `agentstore-verify=${row.verificationToken}`,
          httpsFilePath: "/.well-known/agentstore-verify.txt",
          httpsFileUrl: `https://${row.domain}/.well-known/agentstore-verify.txt`,
        }
      : {}),
    verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Production network deps for domain verification: real DNS TXT
 * lookups + a capped, timeout-bound HTTPS fetch that never follows
 * redirects (the gateway SSRF guard runs on the original URL inside
 * checkDomain; a redirect target would be unguarded, so 3xx fails).
 */
async function productionResolveTxt(_domain: string, name: string): Promise<string[]> {
  const records = await dnsResolveTxt(name);
  return records.map((parts) => parts.join(""));
}

async function productionFetchText(
  url: string,
  options: { timeoutMs: number; maxBytes: number },
): Promise<string> {
  const res = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(options.timeoutMs),
    headers: { accept: "text/plain" },
  });
  if (res.status >= 300) throw new Error(`unexpected HTTP status ${res.status}`);
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > options.maxBytes) {
      await reader.cancel();
      throw new Error("response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function registerDevOrgRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const auth = requireAuth(databaseUrl);

  // Idempotency: key -> stored response (process-local, 24h TTL, cap 1000).
  const IDEM_TTL_MS = 24 * 60 * 60 * 1000;
  const IDEM_CAP = 1000;
  const idem = new Map<string, { bodyHash: string; result: ExecResult; storedAt: number }>();

  // Per-user org-creation rate limit (process-local): 50/hour.
  const CREATE_WINDOW_MS = 60 * 60 * 1000;
  const CREATE_MAX = 50;
  const createHits = new Map<string, number[]>();

  function checkCreateRateLimit(userId: string): number | null {
    const now = Date.now();
    const stamps = (createHits.get(userId) ?? []).filter((t) => now - t < CREATE_WINDOW_MS);
    if (stamps.length >= CREATE_MAX) {
      createHits.set(userId, stamps);
      return Math.max(1, Math.ceil((stamps[0] ?? now) + CREATE_WINDOW_MS - now) / 1000);
    }
    stamps.push(now);
    createHits.set(userId, stamps);
    return null;
  }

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
      if (err instanceof OrgError) {
        return problemResult(err.status, err.code, err.message, err.fields);
      }
      console.error(JSON.stringify({ msg: "dev orgs handler error", error: String(err).slice(0, 200) }));
      return problemResult(500, "server_error", "Something went wrong. Please try again.");
    }
  }

  // Wrap execution with a replay short-circuit: a stored response for
  // the same key+body is returned without re-executing the mutation.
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

  function parseListQuery(req: FastifyRequest): { cursor?: string; limit?: number } | ExecResult {
    const q = req.query as Record<string, string | undefined>;
    let limit: number | undefined;
    if (q.limit !== undefined) {
      if (!/^\d+$/.test(q.limit)) {
        return problemResult(422, "validation_failed", "limit must be an integer between 1 and 100.", [
          { path: "limit", message: "must be 1..100" },
        ]);
      }
      limit = Number.parseInt(q.limit, 10);
    }
    return { cursor: q.cursor, limit };
  }

  function orgIdOf(req: FastifyRequest): string | null {
    const orgId = (req.params as { orgId?: string }).orgId ?? "";
    return UUID_RE.test(orgId) ? orgId : null;
  }

  /* ------------------------------ routes --------------------------- */

  app.post(
    "/dev/v1/organizations",
    { preHandler: auth, schema: { response: { 201: OrgBodySchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateOrgSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "An organization name is required.");
        const retryAfter = checkCreateRateLimit(actor.id);
        if (retryAfter !== null) {
          return {
            ...problemResult(429, "rate_limited", "Too many organizations created recently. Try again later."),
            headers: { "retry-after": String(retryAfter) },
          };
        }
        const { organization, role } = await createOrganization(db, {
          actorId: actor.id,
          actorEmail: actor.email,
          name: parsed.data.name,
          slug: parsed.data.slug,
          countryRegion: parsed.data.countryRegion ?? parsed.data.country,
          type: parsed.data.type,
          description: parsed.data.description,
        });
        return {
          status: 201,
          payload: orgToApi(organization, role),
          headers: { etag: `"${organization.version}"` },
        };
      });
    },
  );

  app.get(
    "/dev/v1/organizations",
    { preHandler: auth, schema: { response: { 200: PageOrgSchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const q = parseListQuery(req);
        if ("status" in q) return q;
        const page = await listMyMemberships(db, actor.id, q);
        return {
          status: 200,
          payload: {
            items: page.items.map((i) => orgToApi(i.organization, i.role, i.joinedAt)),
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
          },
        };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId",
    { preHandler: auth, schema: { response: { 200: OrgBodySchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const { organization, role } = await getOrganization(db, orgId, actor.id);
        return {
          status: 200,
          payload: orgToApi(organization, role),
          headers: { etag: `"${organization.version}"` },
        };
      });
    },
  );

  app.patch(
    "/dev/v1/organizations/:orgId",
    { preHandler: auth, schema: { response: { 200: OrgBodySchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = UpdateOrgSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "No valid organization fields were provided.");
        if (Object.keys(parsed.data).length === 0) {
          return problemResult(422, "validation_failed", "Provide at least one field to update: name, countryRegion, type, description, or status.", [
            { path: "body", message: "empty patch" },
          ]);
        }
        let ifMatch: number | undefined;
        const rawIfMatch = req.headers["if-match"];
        if (typeof rawIfMatch === "string" && rawIfMatch.trim()) {
          const cleaned = rawIfMatch.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
          if (!/^\d+$/.test(cleaned)) {
            return problemResult(422, "validation_failed", "If-Match must be the organization's current version number.", [
              { path: "If-Match", message: "must be a version number" },
            ]);
          }
          ifMatch = Number.parseInt(cleaned, 10);
        }
        const { organization, role } = await updateOrganization(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          patch: {
            name: parsed.data.name,
            countryRegion: parsed.data.countryRegion ?? (parsed.data.country ? normalizeCountry(parsed.data.country) : undefined),
            type: parsed.data.type,
            description: parsed.data.description,
            status: parsed.data.status,
          },
          ifMatch,
        });
        return {
          status: 200,
          payload: orgToApi(organization, role),
          headers: { etag: `"${organization.version}"` },
        };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/members",
    { preHandler: auth, schema: { response: { 200: PageMemberSchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const q = parseListQuery(req);
        if ("status" in q) return q;
        const page = await listMembers(db, orgId, actor.id, q);
        return {
          status: 200,
          payload: {
            items: page.items.map((m) => ({
              id: m.id,
              userId: m.userId,
              email: m.email,
              name: m.name,
              role: m.role,
              joinedAt: m.joinedAt.toISOString(),
            })),
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
          },
        };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/members",
    { preHandler: auth, schema: { response: { 201: MemberBodySchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = AddMemberSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "userId and a valid role are required.");
        const row = await addMember(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          userId: parsed.data.userId,
          role: parsed.data.role,
        });
        return {
          status: 201,
          payload: { id: row.id, userId: row.userId, role: row.role, joinedAt: row.createdAt.toISOString() },
        };
      });
    },
  );

  app.patch(
    "/dev/v1/organizations/:orgId/members/:userId",
    { preHandler: auth, schema: { response: { 200: MemberBodySchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const targetUserId = (req.params as { userId?: string }).userId ?? "";
        if (!UUID_RE.test(targetUserId)) return problemResult(404, "not_found", "Member not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = ChangeRoleSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A valid role is required.");
        const row = await changeMemberRole(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          targetUserId,
          role: parsed.data.role,
        });
        return {
          status: 200,
          payload: { id: row.id, userId: row.userId, role: row.role, joinedAt: row.createdAt.toISOString() },
        };
      });
    },
  );

  app.delete(
    "/dev/v1/organizations/:orgId/members/:userId",
    {
      preHandler: auth,
      schema: {
        response: {
          200: {
            type: "object",
            required: ["removed", "userId"],
            properties: { removed: { type: "boolean" }, userId: str },
          },
          ...problemResponses,
        },
      },
    },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const targetUserId = (req.params as { userId?: string }).userId ?? "";
        if (!UUID_RE.test(targetUserId)) return problemResult(404, "not_found", "Member not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const removed = await removeMember(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          targetUserId,
        });
        return { status: 200, payload: { removed: removed.removed, userId: removed.userId } };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/invitations",
    { preHandler: auth, schema: { response: { 200: PageInvitationSchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const q = parseListQuery(req);
        if ("status" in q) return q;
        const page = await listInvitations(db, orgId, actor.id, q);
        return {
          status: 200,
          payload: {
            items: page.items.map((inv) => ({
              id: inv.id,
              email: inv.email,
              role: inv.role,
              expiresAt: inv.expiresAt.toISOString(),
              createdAt: inv.createdAt.toISOString(),
              invitedBy: inv.invitedBy,
              acceptedAt: inv.acceptedAt ? inv.acceptedAt.toISOString() : null,
              revokedAt: inv.revokedAt ? inv.revokedAt.toISOString() : null,
            })),
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
          },
        };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/invitations",
    { preHandler: auth, schema: { response: { 201: InvitationCreateSchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = InviteSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A valid email and role are required.");
        const { invitation, token } = await inviteMember(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          email: parsed.data.email,
          role: parsed.data.role,
        });
        return {
          status: 201,
          payload: {
            invitationId: invitation.id,
            organizationId: invitation.organizationId,
            email: invitation.email,
            role: invitation.role,
            expiresAt: invitation.expiresAt.toISOString(),
            token,
            emailSent: false,
          },
        };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/invitations/:invitationId/revoke",
    {
      preHandler: auth,
      schema: {
        response: {
          200: {
            type: "object",
            required: ["invitationId", "revokedAt"],
            properties: { invitationId: str, revokedAt: str },
          },
          ...problemResponses,
        },
      },
    },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const invitationId = (req.params as { invitationId?: string }).invitationId ?? "";
        if (!UUID_RE.test(invitationId)) return problemResult(404, "not_found", "Invitation not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const inv = await revokeInvitation(db, {
          orgId,
          invitationId,
          actorId: actor.id,
          actorEmail: actor.email,
        });
        return {
          status: 200,
          payload: { invitationId: inv.id, revokedAt: inv.revokedAt?.toISOString() ?? new Date().toISOString() },
        };
      });
    },
  );

  app.post(
    "/dev/v1/invitations/accept",
    {
      preHandler: auth,
      schema: {
        response: {
          201: {
            type: "object",
            required: ["organizationId", "role", "userId"],
            properties: { organizationId: str, role: str, userId: str },
          },
          ...problemResponses,
        },
      },
    },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = AcceptSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "An invitation token is required.");
        const accepted = await acceptInvitation(db, {
          token: parsed.data.token,
          userId: actor.id,
          actorEmail: actor.email,
        });
        return {
          status: 201,
          payload: {
            organizationId: accepted.organization.id,
            role: accepted.role,
            userId: accepted.member.userId,
          },
        };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/domains",
    { preHandler: auth, schema: { response: { 200: PageDomainSchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const rows = await listDomains(db, orgId, actor.id);
        return {
          status: 200,
          payload: { items: rows.map((r) => domainToApi(r)), nextCursor: null, hasMore: false },
        };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/domains",
    { preHandler: auth, schema: { response: { 201: DomainBodySchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = AddDomainSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A domain is required.");
        const row = await addDomain(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          domain: parsed.data.domain,
        });
        return { status: 201, payload: domainToApi(row, true) };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/domains/:domain/verify",
    { preHandler: auth, schema: { response: { 200: DomainVerifyBodySchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const rawDomain = (req.params as { domain?: string }).domain ?? "";
        let domain = rawDomain;
        try {
          domain = decodeURIComponent(rawDomain);
        } catch {
          domain = rawDomain;
        }
        const result = await verifyDomain(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          domain,
          deps: { resolveTxt: productionResolveTxt, fetchText: productionFetchText },
        });
        return {
          status: 200,
          payload: {
            ...domainToApi(result.row),
            state: result.state,
            failureReason: result.failureReason ?? null,
          },
        };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/agreements",
    { preHandler: auth, schema: { response: { 200: PageAgreementSchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listAgreements(db, orgId, actor.id);
        return {
          status: 200,
          payload: {
            items: items.map((a) => ({
              id: a.id,
              kind: a.kind,
              version: a.version,
              status: a.status,
              effectiveAt: a.effectiveAt ? a.effectiveAt.toISOString() : null,
              accepted: a.accepted,
              acceptedAt: a.acceptedAt ? a.acceptedAt.toISOString() : null,
            })),
            nextCursor: null,
            hasMore: false,
          },
        };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/agreements",
    { preHandler: auth, schema: { response: { 201: AgreementAcceptResultSchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = AcceptAgreementBodySchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "An agreement id and your typed name are required.");
        const ipHash = createHash("sha256").update(req.ip || "unknown").digest("hex");
        const result = await acceptAgreement(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          agreementId: parsed.data.agreementId,
          typedName: parsed.data.typedName,
          ipHash,
        });
        return {
          status: 201,
          payload: { ...result, acceptedAt: result.acceptedAt.toISOString() },
        };
      });
    },
  );
}
