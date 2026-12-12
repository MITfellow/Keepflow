import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { workspaceMembers, workspaces } from "../db/schema.js";
import { requireAuth } from "../auth.js";
import { extractBearerToken, requiredScopesFor, type DevTokenPrincipal } from "../auth/devTokenAuth.js";
import { verifyToken } from "../orgs/tokens.js";
import { getWorkspacePolicyState } from "../kernel/policy.js";
import { getDeviceStatus, touchDeviceLastSeen } from "../devices/service.js";
import { errorResponses } from "../openapi.js";
import { z } from "zod";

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
    // C-2 (ADR-0020 follow-on): present only when the caller sent
    // `x-agentstore-device-id` — "active" | "revoked" for a device in
    // this workspace, "unknown" for any other id (old core / register
    // race). Omitted entirely for callers without the header.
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
      // C-2 device status (ADR-0020 follow-on): optional
      // `x-agentstore-device-id` header. Known device in this
      // workspace → touch last_seen (awaited so the stamp is durable
      // before we answer, but ANY touch failure is swallowed — a
      // stale stamp must never fail a policy read) and report its
      // status. Unknown/malformed id → "unknown", never an error
      // (old cores and the self-register race must not break).
      // Absent header → no deviceStatus field (back-compat).
      const deviceHeader = req.headers["x-agentstore-device-id"];
      let deviceStatus: "active" | "revoked" | "unknown" | undefined;
      if (typeof deviceHeader === "string" && deviceHeader.trim().length > 0) {
        const deviceId = deviceHeader.trim();
        if (z.string().uuid().safeParse(deviceId).success) {
          const known = await getDeviceStatus(ctx.db, {
            workspaceId: ctx.workspaceId,
            deviceId,
          }).catch(() => null);
          if (known) {
            deviceStatus = known.status;
            await touchDeviceLastSeen(ctx.db, {
              workspaceId: ctx.workspaceId,
              deviceId,
            }).catch(() => false);
          } else {
            deviceStatus = "unknown";
          }
        } else {
          deviceStatus = "unknown";
        }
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
