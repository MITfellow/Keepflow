import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { AgentDetailSchema, type AgentDetail } from "@agentstore/contracts";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { devTokenPreHandler } from "../auth/devTokenAuth.js";
import { recordAudit } from "../audit.js";
import { SsrfError, assertPublicHttpsUrl } from "../gateway/egress.js";
import { agents, agentVersions, organizations, orgTools } from "../db/schema.js";
import {
  ListingError,
  assertMember,
  assertWriteRole,
  getOrgAgent,
} from "../catalog/devListings.js";
import { LifecycleError } from "../catalog/lifecycle.js";
import { ReleaseError } from "../catalog/releases.js";
import { PlaygroundError, createPlaygroundRun, getPlaygroundRun, listPlaygroundRuns, packageDraft } from "../catalog/playground.js";
import { WIDENING_CODES, lintManifest, type LintManifestLike } from "../catalog/scopeLint.js";
import { PackageValidationError } from "../catalog/validate.js";
import type { SignatureEnvelope } from "../catalog/signing.js";
import { RunTransitionError } from "../runtime/lifecycle.js";
import type { ModelConfig } from "../runtime/provider.js";

/**
 * Developer Portal Studio routes (D4, /dev/v1): org tool registry,
 * manifest scope lint, playground runs (recorded dry-run + gated
 * live-test), draft packaging, and the live-test opt-in. Same
 * envelope as devAgents/devReleases: problem+json handler errors
 * (no Fastify body schemas, so Zod failures return 422
 * problem+json), session-cookie auth via requireAuth, and
 * Idempotency-Key honored on mutations through a process-local Map
 * (24h TTL, capped at 1000 entries — same local design as D1–D3).
 * Provider config mirrors routes/runs.ts: index.ts passes the
 * env-derived model config, defaulting to the deterministic fake.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOOL_SLUG_RE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;
const SCOPE_ITEM_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

const EnvelopeSchema = z.object({
  keyId: z.string().min(1).max(200),
  alg: z.string().min(1).max(32),
  sig: z.string().min(1).max(10_000),
});
const CreateToolSchema = z.object({
  slug: z.string().min(1).max(100).regex(TOOL_SLUG_RE),
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(5000).optional(),
  scopes: z.array(z.string().min(1).max(100).regex(SCOPE_ITEM_RE)).max(50).default([]),
  risk: z.enum(["low", "medium", "high"]).default("medium"),
  endpointUrl: z.string().min(1).max(2048).optional(),
});
const LintSchema = z.object({
  manifest: z.unknown().optional(),
});
const PlaygroundRunSchema = z.object({
  task: z.string().min(1).max(4000),
  mode: z.enum(["dry-run", "live-test"]).optional(),
  version: z.string().min(1).max(64).optional(),
  confirmLiveTest: z.boolean().optional(),
});
const PackageSchema = z.object({
  envelope: EnvelopeSchema.optional(),
});
const LiveTestOptInSchema = z.object({
  enabled: z.boolean(),
});

/* ------------------------------ helpers ---------------------------- */
type ExecResult = { status: number; payload: unknown; headers?: Record<string, string> };
type OrgToolRow = typeof orgTools.$inferSelect;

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
  if (err instanceof PlaygroundError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ListingError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ReleaseError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof SsrfError) {
    return problemResult(422, "ssrf_blocked", err.message, [
      { path: "endpointUrl", issue: "ssrf_blocked", message: err.message },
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
  if (err instanceof LifecycleError || err instanceof RunTransitionError) {
    return problemResult(409, "invalid_transition", err.message);
  }
  console.error(JSON.stringify({ msg: "dev studio handler error", error: String(err).slice(0, 200) }));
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

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ""}` : String(err);
  return msg.includes("23505") || msg.includes("unique");
}

function toolView(row: OrgToolRow): Record<string, unknown> {
  return {
    id: row.id,
    organizationId: row.organizationId,
    slug: row.slug,
    name: row.name,
    description: row.description ?? "",
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    risk: row.risk,
    endpointUrl: row.endpointUrl,
    enabled: row.enabled ?? true,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function registerDevStudioRoutes(
  app: FastifyInstance,
  databaseUrl: string | undefined,
  modelConfig: ModelConfig = {},
): void {
  const auth = requireAuth(databaseUrl);
  const tokenDb = getDb(databaseUrl);
  const tokenPre = tokenDb ? devTokenPreHandler(tokenDb) : async () => {};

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

  function slugOf(req: FastifyRequest): string {
    return (req.params as { slug?: string }).slug ?? "";
  }

  async function requireWrite(db: Db, orgId: string, actorId: string): Promise<void> {
    const member = await assertMember(db, orgId, actorId);
    assertWriteRole(member);
  }

  /** Second-newest version manifest (the widening baseline), or null. */
  async function loadPreviousVersionManifest(db: Db, slug: string): Promise<AgentDetail | null> {
    const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, slug));
    const agent = agentRows[0];
    if (!agent) return null;
    const versionRows = await db
      .select()
      .from(agentVersions)
      .where(eq(agentVersions.agentId, agent.id))
      .orderBy(desc(agentVersions.updatedAt), desc(agentVersions.createdAt))
      .limit(2);
    const prior = versionRows[1];
    if (!prior) return null;
    const parsed = AgentDetailSchema.safeParse(prior.manifest);
    return parsed.success ? parsed.data : null;
  }

  /* ------------------------------ org tools ------------------------------ */

  app.post(
    "/dev/v1/organizations/:orgId/tools",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateToolSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A tool slug is required.");
        await requireWrite(db, orgId, actor.id);

        if (parsed.data.endpointUrl) {
          try {
            await assertPublicHttpsUrl(parsed.data.endpointUrl);
          } catch (err) {
            if (err instanceof SsrfError) {
              return problemResult(422, "ssrf_blocked", err.message, [
                { path: "endpointUrl", issue: "ssrf_blocked", message: err.message },
              ]);
            }
            throw err;
          }
        }

        const existing = await db
          .select({ id: orgTools.id })
          .from(orgTools)
          .where(and(eq(orgTools.organizationId, orgId), eq(orgTools.slug, parsed.data.slug)));
        if (existing[0]) {
          throw new ListingError(409, "tool_slug_taken", "That tool slug is already registered for this organization. Choose another.");
        }
        let row: OrgToolRow | undefined;
        try {
          [row] = await db
            .insert(orgTools)
            .values({
              organizationId: orgId,
              slug: parsed.data.slug,
              name: parsed.data.name ?? null,
              description: parsed.data.description ?? "",
              scopes: parsed.data.scopes,
              risk: parsed.data.risk,
              endpointUrl: parsed.data.endpointUrl ?? null,
              enabled: true,
              createdBy: actor.id,
            })
            .returning();
        } catch (err) {
          if (isUniqueViolation(err)) {
            throw new ListingError(409, "tool_slug_taken", "That tool slug is already registered for this organization. Choose another.");
          }
          throw err;
        }
        if (!row) throw new ListingError(500, "server_error", "Could not register the tool.");
        await recordAudit(db, {
          actor: actor.id,
          action: "dev_tool.created",
          target: "organization",
          inputSummary: { organizationId: orgId, slug: row.slug, risk: row.risk },
          result: "ok",
        });
        return { status: 201, payload: toolView(row) };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/tools",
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
        const rows = await db
          .select()
          .from(orgTools)
          .where(eq(orgTools.organizationId, orgId))
          .orderBy(asc(orgTools.createdAt), asc(orgTools.id));
        return { status: 200, payload: { items: rows.map(toolView) } };
      });
    },
  );

  app.delete(
    "/dev/v1/organizations/:orgId/tools/:toolId",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const toolId = (req.params as { toolId?: string }).toolId ?? "";
        if (!UUID_RE.test(toolId)) return problemResult(404, "not_found", "Tool not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        await requireWrite(db, orgId, actor.id);
        const rows = await db
          .select()
          .from(orgTools)
          .where(and(eq(orgTools.id, toolId), eq(orgTools.organizationId, orgId)));
        const tool = rows[0];
        if (!tool) throw new ListingError(404, "not_found", "Tool not found.");
        if (tool.enabled !== false) {
          await db
            .update(orgTools)
            .set({ enabled: false, updatedAt: new Date() })
            .where(eq(orgTools.id, tool.id));
        }
        await recordAudit(db, {
          actor: actor.id,
          action: "dev_tool.disabled",
          target: "organization",
          inputSummary: { organizationId: orgId, slug: tool.slug, toolId: tool.id },
          result: "ok",
        });
        return { status: 200, payload: { disabled: true } };
      });
    },
  );

  /* ------------------------------ scope lint ------------------------------ */

  app.post(
    "/dev/v1/organizations/:orgId/agents/:slug/lint",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = LintSchema.safeParse(req.body ?? {});
        if (!parsed.success) return validationResult(parsed.error, "The manifest must be a JSON object.");
        const slug = slugOf(req);
        // Member check + cross-org 404 + stored draft manifest.
        const draft = await getOrgAgent(db, orgId, slug, actor.id);

        let current: AgentDetail | LintManifestLike;
        let previous: LintManifestLike | null;
        if (parsed.data.manifest !== undefined) {
          const override = parsed.data.manifest;
          if (typeof override !== "object" || override === null || Array.isArray(override)) {
            return problemResult(422, "validation_failed", "The manifest must be a JSON object.", [
              { path: "manifest", issue: "manifest_invalid", message: "manifest must be a JSON object" },
            ]);
          }
          current = override as LintManifestLike;
          // An override is compared against the stored draft it would replace.
          previous = draft.manifest;
        } else {
          current = draft.manifest;
          previous = await loadPreviousVersionManifest(db, slug);
        }

        const toolRows = await db
          .select()
          .from(orgTools)
          .where(and(eq(orgTools.organizationId, orgId), eq(orgTools.enabled, true)));
        const enabledTools = toolRows.map((r) => ({
          slug: r.slug,
          scopes: Array.isArray(r.scopes) ? (r.scopes as string[]) : [],
          risk: r.risk,
          endpointUrl: r.endpointUrl,
        }));
        const findings = lintManifest(current, { orgTools: enabledTools, previousManifest: previous });
        const widening = findings.filter((f) => WIDENING_CODES.has(f.code));
        return { status: 200, payload: { findings, widening } };
      });
    },
  );

  /* ------------------------------ playground ------------------------------ */

  app.post(
    "/dev/v1/organizations/:orgId/agents/:slug/playground-runs",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = PlaygroundRunSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A task is required.");
        const result = await createPlaygroundRun(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          slug: slugOf(req),
          version: parsed.data.version,
          task: parsed.data.task,
          mode: parsed.data.mode ?? "dry-run",
          confirmLiveTest: parsed.data.confirmLiveTest,
          envConfig: modelConfig,
        });
        return {
          status: 201,
          payload: {
            runId: result.runId,
            status: result.status,
            mode: result.mode,
            ...(result.output !== null && result.output !== undefined ? { output: result.output } : {}),
          },
        };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/playground-runs",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listPlaygroundRuns(db, orgId, actor.id);
        return { status: 200, payload: { items } };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/playground-runs/:runId",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const runId = (req.params as { runId?: string }).runId ?? "";
        if (!UUID_RE.test(runId)) return problemResult(404, "not_found", "Playground run not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const detail = await getPlaygroundRun(db, orgId, actor.id, runId);
        return { status: 200, payload: detail };
      });
    },
  );

  /* ------------------------------ packaging + opt-in ------------------------------ */

  app.post(
    "/dev/v1/organizations/:orgId/agents/:slug/package",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = PackageSchema.safeParse(req.body ?? {});
        if (!parsed.success) return validationResult(parsed.error, "The signature envelope is invalid.");
        const result = await packageDraft(db, {
          orgId,
          actorId: actor.id,
          slug: slugOf(req),
          envelope: (parsed.data.envelope ?? null) as unknown as SignatureEnvelope | null,
        });
        return { status: 200, payload: result };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/live-test-opt-in",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = LiveTestOptInSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "enabled (boolean) is required.");
        const member = await assertMember(db, orgId, actor.id);
        if (member.role !== "owner" && member.role !== "admin") {
          throw new ListingError(403, "forbidden", "You need an owner or admin role to change live-test settings.");
        }
        const [updated] = await db
          .update(organizations)
          .set({ liveTestEnabled: parsed.data.enabled, updatedAt: new Date() })
          .where(eq(organizations.id, orgId))
          .returning({ id: organizations.id });
        if (!updated) return problemResult(404, "not_found", "Organization not found.");
        await recordAudit(db, {
          actor: actor.id,
          action: "organization.live_test_opt_in",
          target: "organization",
          inputSummary: { organizationId: orgId, enabled: parsed.data.enabled },
          result: "ok",
        });
        return { status: 200, payload: { enabled: parsed.data.enabled } };
      });
    },
  );
}
