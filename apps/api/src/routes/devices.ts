import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { desc, eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { workspaceMembers, workspaces } from "../db/schema.js";
import { requireAuth } from "../auth.js";
import { extractBearerToken, type DevTokenPrincipal } from "../auth/devTokenAuth.js";
import { verifyToken } from "../orgs/tokens.js";
import { listDevices, registerDevice, revokeDevice } from "../devices/service.js";
import { ErrorBodySchema, errorResponses } from "../openapi.js";

/**
 * Device install routes (C-2 v1, ADR-0020 follow-on):
 * `POST /v1/devices/register`, `GET /v1/devices`,
 * `POST /v1/devices/:id/revoke`.
 *
 * Auth mirrors routes/devicePolicy.ts exactly (verbatim deviceAuth +
 * resolveNewest glue): session-cookie resolution via `requireAuth`,
 * plus bearer API tokens — the credential a paired Local Core holds.
 * The workspace-less aliases resolve to the caller's newest workspace.
 * Unknown/cross-workspace device ids are a plain 404 (never 403), so
 * another workspace's devices are not leaked.
 *
 * Validation is zod in the handler (not Fastify body schema) so bad
 * input answers the spec'd 422 validation_error rather than
 * Fastify's 400 ajv shape. GET /v1/devices/policy stays in
 * routes/devicePolicy.ts (registered separately).
 */

const RegisterDeviceSchema = z.object({
  name: z.string().trim().min(1).max(120),
  os: z.string().trim().min(1).max(40),
  arch: z.string().trim().min(1).max(40),
  coreVersion: z.string().trim().min(1).max(40).nullable().optional(),
  publicKeyFingerprint: z
    .string()
    .min(16)
    .max(128)
    .regex(/^[0-9a-f]+$/i, "publicKeyFingerprint must be hex"),
});

const DeviceOut = {
  type: "object",
  required: [
    "deviceId",
    "name",
    "os",
    "arch",
    "coreVersion",
    "publicKeyFingerprint",
    "status",
    "lastSeenAt",
    "createdAt",
  ],
  properties: {
    deviceId: { type: "string" },
    name: { type: "string" },
    os: { type: "string" },
    arch: { type: "string" },
    coreVersion: { type: ["string", "null"] },
    publicKeyFingerprint: { type: "string" },
    status: { type: "string" },
    lastSeenAt: { type: ["string", "null"] },
    createdAt: { type: "string" },
  },
} as const;

const RegisterDeviceOut = {
  type: "object",
  required: ["deviceId", "status", "createdAt", "updatedAt", "lastSeenAt"],
  properties: {
    deviceId: { type: "string" },
    status: { type: "string" },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
    lastSeenAt: { type: ["string", "null"] },
  },
} as const;

const DeviceListOut = {
  type: "object",
  required: ["devices", "total"],
  properties: {
    devices: { type: "array", items: DeviceOut },
    total: { type: "integer" },
  },
} as const;

const RevokeDeviceOut = {
  type: "object",
  required: ["deviceId", "status"],
  properties: {
    deviceId: { type: "string" },
    status: { type: "string" },
  },
} as const;

const err = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerDeviceRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const sessionAuth = requireAuth(databaseUrl);

  // Verbatim auth glue from routes/devicePolicy.ts: session OR
  // bearer-token auth. No bearer → the exact `requireAuth` used by
  // the threads routes. Bearer present → verifyToken seam
  // (unknown/revoked/expired = hard 401, never fall through to
  // another identity); success stamps req.devToken + req.authUser.
  // A missing DB delegates to requireAuth (honest 503 not_configured).
  const deviceAuth = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const bearer = extractBearerToken(req);
    if (!bearer) {
      await sessionAuth(req, reply);
      return;
    }
    const db = databaseUrl ? getDb(databaseUrl) : null;
    if (!db) {
      await sessionAuth(req, reply);
      return;
    }
    const verified = await verifyToken(db, bearer);
    if (!verified) {
      err(reply, 401, "unauthorized", "Sign in required.");
      return;
    }
    const principal: DevTokenPrincipal = {
      kind: "token",
      userId: verified.createdBy,
      organizationId: verified.organizationId,
      scopes: verified.scopes,
      tokenId: verified.tokenId,
    };
    req.devToken = principal;
    if (!req.authUser) {
      req.authUser = {
        id: principal.userId,
        email: "",
        name: "API token",
        role: "user",
      };
    }
  };

  // Verbatim resolveNewest pattern from routes/devicePolicy.ts /
  // routes/threads.ts: the workspace-less alias resolves to the
  // caller's newest workspace.
  const resolveNewest = async (req: FastifyRequest, reply: FastifyReply) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) {
      err(reply, 503, "not_configured", "Database is not configured.");
      return null;
    }
    const rows = await db
      .select({ workspace: workspaces })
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
    return { db, workspaceId: ws.id };
  };

  // A non-uuid id can never name a device; answer the same plain 404
  // as an unknown/cross-workspace id instead of letting Postgres throw.
  const deviceIdOr404 = (req: FastifyRequest, reply: FastifyReply): string | null => {
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) {
      err(reply, 404, "not_found", "Device not found.");
      return null;
    }
    return id;
  };

  app.post(
    "/v1/devices/register",
    {
      preHandler: deviceAuth,
      schema: { response: { 201: RegisterDeviceOut, 422: ErrorBodySchema, ...errorResponses } },
    },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      const parsed = RegisterDeviceSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return err(reply, 422, "validation_error", "Check the device registration fields.");
      }
      const device = await registerDevice(ctx.db, {
        workspaceId: ctx.workspaceId,
        ...parsed.data,
      });
      return reply.status(201).send(device);
    },
  );

  app.get(
    "/v1/devices",
    {
      preHandler: deviceAuth,
      schema: { response: { 200: DeviceListOut, ...errorResponses } },
    },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      const result = await listDevices(ctx.db, { workspaceId: ctx.workspaceId });
      return reply.send(result);
    },
  );

  app.post(
    "/v1/devices/:id/revoke",
    {
      preHandler: deviceAuth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: { 200: RevokeDeviceOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      const id = deviceIdOr404(req, reply);
      if (!id) return;
      const revoked = await revokeDevice(ctx.db, { workspaceId: ctx.workspaceId, deviceId: id });
      if (!revoked) return err(reply, 404, "not_found", "Device not found.");
      return reply.send(revoked);
    },
  );
}
