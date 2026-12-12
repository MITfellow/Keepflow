import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { workspaceMembers, workspaces } from "../db/schema.js";
import { requireAuth } from "../auth.js";
import { extractBearerToken, requiredScopesFor, type DevTokenPrincipal } from "../auth/devTokenAuth.js";
import { verifyToken } from "../orgs/tokens.js";
import { getWorkspacePolicyState } from "../kernel/policy.js";
import { getDeviceByTokenHash, hashDeviceToken, touchDeviceLastSeen } from "../devices/service.js";
import { errorResponses } from "../openapi.js";

/**
 * Device revocation policy (ADR-0020 v1): `GET /v1/devices/policy`
 * returns the kill-switch state of the resolved workspace so a
 * paired Local Core can fail closed within one fetch. Read-only; no
 * mutation, no new tables.
 *
 * Auth mirrors the threads routes (routes/threads.ts): session-cookie
 * resolution via `requireAuth`, plus bearer API tokens — the
 * credential a paired Local Core actually holds. Session requests
 * resolve to the caller's newest workspace; bearer requests are
 * scope-checked (agents:read, SCOPE_REQUIREMENTS) and resolve by the
 * token's organizationId to the workspace linked to that org
 * (creator must still be a member) — no creator-newest fallback for
 * tokens (D-05); a token with no org claim or no such workspace is
 * 403 token_workspace_mismatch.
 *
 * Deliberately OMITTED fields (ADR-0020 allows omission over invented
 * state; see the slice report):
 * - `suspendedAgentSlugs`: `agents.suspended` is platform-global and
 *   `agents` has no workspace column. The only workspace-adjacent
 *   joins are `workspaces.organizationId` (schema.ts: "NEVER grants
 *   org-data access") and per-workspace `installations` subsets —
 *   neither is a correct workspace-scoped revocation list.
 * - `revokedVersions`: `agent_versions.state` has no revoked state
 *   (draft/submitted/published/suspended/archived lifecycle), and
 *   `review_decisions` is an append-only decision log, not version
 *   state. No real source exists today.
 */

export const DEVICE_POLICY_TTL_SECONDS = 300;

const DevicePolicyOut = {
  type: "object",
  required: ["workspaceId", "killSwitchEnabled", "fetchedAt", "ttlSeconds"],
  properties: {
    workspaceId: { type: "string" },
    killSwitchEnabled: { type: "boolean" },
    fetchedAt: { type: "string" },
    ttlSeconds: { type: "integer" },
    // C-2 + D-06: present only when the caller authenticated a
    // device with `x-agentstore-device-token` — "active" | "revoked"
    // for that device. Omitted entirely for callers presenting no
    // device credential (back-compat pin).
    deviceStatus: { type: "string" },
  },
} as const;

const err = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerDevicePolicyRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const sessionAuth = requireAuth(databaseUrl);

  // Session OR bearer-token auth. No bearer → the exact `requireAuth`
  // used by the threads routes. Bearer present → verifyToken seam
  // (unknown/revoked/expired = hard 401, never fall through to
  // another identity); success stamps req.devToken + req.authUser the
  // same way devTokenPreHandler does (D-05: including its scope check
  // via requiredScopesFor — see module header). A missing DB
  // delegates to requireAuth, which answers honest 503 not_configured.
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
    // D-05 scope enforcement, mirroring routes/threads.ts exactly:
    // policy reads require agents:read (SCOPE_REQUIREMENTS).
    const required = requiredScopesFor(req.method, req.url);
    if (!required || required.some((scope) => !verified.scopes.includes(scope))) {
      err(reply, 403, "token_scope_insufficient", "This API token does not have the scope required for this operation.");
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

  // Workspace resolution (D-05): session requests keep the verbatim
  // resolveNewest pattern — the caller's newest workspace. Bearer
  // requests (req.devToken set by deviceAuth) resolve by the token's
  // organizationId to the workspace linked to that org, requiring the
  // token creator to still be a member; no org claim or no such
  // workspace is 403 token_workspace_mismatch — never the creator's
  // newest workspace.
  const resolveWorkspace = async (req: FastifyRequest, reply: FastifyReply) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) {
      err(reply, 503, "not_configured", "Database is not configured.");
      return null;
    }
    if (req.devToken) {
      const organizationId = req.devToken.organizationId;
      const rows = organizationId
        ? await db
            .select({ workspace: workspaces })
            .from(workspaceMembers)
            .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
            .where(
              and(
                eq(workspaceMembers.userId, req.devToken.userId),
                eq(workspaces.organizationId, organizationId),
              ),
            )
            .orderBy(desc(workspaces.createdAt))
            .limit(1)
        : [];
      const ws = rows[0]?.workspace;
      if (ws) {
        return { db, workspaceId: ws.id };
      }
      // Legacy signup workspaces have organizationId = null (no org-linked
      // workspace exists for this creator at all). Only then fall back to
      // the creator's newest member workspace so pairing keeps working;
      // creators WITH org-linked workspaces stay pinned (403 mismatch).
      const linked = await db
        .select({ id: workspaces.id })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
        .where(
          and(
            eq(workspaceMembers.userId, req.devToken.userId),
            isNotNull(workspaces.organizationId),
          ),
        )
        .limit(1);
      if (!linked[0]) {
        const anyRows = await db
          .select({ workspace: workspaces })
          .from(workspaceMembers)
          .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
          .where(eq(workspaceMembers.userId, req.devToken.userId))
          .orderBy(desc(workspaces.createdAt))
          .limit(1);
        const anyWs = anyRows[0]?.workspace;
        if (anyWs) {
          return { db, workspaceId: anyWs.id };
        }
      }
      err(reply, 403, "token_workspace_mismatch", "This API token is not linked to a workspace for its organization.");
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

  app.get(
    "/v1/devices/policy",
    {
      preHandler: deviceAuth,
      schema: { response: { 200: DevicePolicyOut, ...errorResponses } },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      const state = await getWorkspacePolicyState(ctx.db, ctx.workspaceId);
      if (!state) return err(reply, 404, "not_found", "No workspace found.");
      // D-06 device credential: `x-agentstore-device-token` (the PoP-
      // issued per-device token) authenticates the device. Its
      // SHA-256 resolves the device row globally: unknown token →
      // 401 device_token_invalid; a token from another workspace →
      // 403 device_token_mismatch; a match → deviceStatus from the
      // row + last_seen touch (awaited so the stamp is durable
      // before we answer, but ANY touch failure is swallowed — a
      // stale stamp must never fail a policy read). The legacy
      // `x-agentstore-device-id` self-assertion alone is no longer
      // accepted: id present without a token → 401. Neither header →
      // no deviceStatus field (back-compat pin, unchanged).
      const stringHeader = (value: string | string[] | undefined): string | undefined => {
        const raw = Array.isArray(value) ? value[0] : value;
        return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
      };
      const deviceIdHeader = stringHeader(req.headers["x-agentstore-device-id"]);
      const deviceTokenHeader = stringHeader(req.headers["x-agentstore-device-token"]);
      let deviceStatus: "active" | "revoked" | undefined;
      if (deviceTokenHeader !== undefined) {
        const byToken = await getDeviceByTokenHash(ctx.db, hashDeviceToken(deviceTokenHeader)).catch(
          () => null,
        );
        if (!byToken) {
          return err(reply, 401, "device_token_invalid", "This device credential is not recognized.");
        }
        if (byToken.workspaceId !== ctx.workspaceId) {
          return err(
            reply,
            403,
            "device_token_mismatch",
            "This device credential belongs to a different workspace.",
          );
        }
        deviceStatus = byToken.status;
        await touchDeviceLastSeen(ctx.db, {
          workspaceId: ctx.workspaceId,
          deviceId: byToken.deviceId,
        }).catch(() => false);
      } else if (deviceIdHeader !== undefined) {
        return err(reply, 401, "device_token_invalid", "This device credential is not recognized.");
      }
      return reply.send({
        workspaceId: state.workspaceId,
        killSwitchEnabled: state.killSwitchEnabled,
        fetchedAt: new Date().toISOString(),
        ttlSeconds: DEVICE_POLICY_TTL_SECONDS,
        ...(deviceStatus !== undefined ? { deviceStatus } : {}),
      });
    },
  );
}
