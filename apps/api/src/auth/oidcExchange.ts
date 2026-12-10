import { createHash, createPublicKey, randomBytes, verify as cryptoVerify, type JsonWebKey } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import { apiTokens, organizations, organizationMembers, users } from "../db/schema.js";
import {
  OrgError,
  canEditOrganization,
  getMembership,
} from "../orgs/service.js";
import {
  normalizeIssuerUrl,
  resolveNowMs,
  type FetchFn,
  type OidcConfig,
  type OidcNow,
} from "./oidc.js";

/**
 * OIDC trusted publishing exchange (D7).
 *
 * A CI job (e.g. GitHub Actions) obtains a short-lived OIDC ID token
 * and POSTs it to /dev/v1/auth/oidc-exchange. This module verifies
 * the token against the issuer's discovery document + JWKS (RS256
 * only), matches its repository/ref/workflow claims against the
 * per-org allowlist (`org_ci_trusted_publishers`, migration 0027),
 * and mints a ≤10-minute API token carrying ONLY `releases:submit`.
 * The plaintext is returned once; only its SHA-256 hash is stored,
 * mirroring src/orgs/tokens.ts.
 *
 * The minted token's `created_by` is the allowlist row's creator,
 * falling back to the organization's earliest owner (api_tokens.
 * created_by is NOT NULL). Neither the plaintext nor its hash is
 * written to the audit log.
 *
 * Audience: the OIDC config's `clientId` (the same SSO app
 * registration). GitHub Actions can be told to address that audience
 * via `audience:` in actions/configure-pages / oidc token requests
 * only for some providers — deployments whose CI tokens carry a
 * different audience pass `audience` explicitly at exchange time;
 * the route keeps one configured audience for v1.
 *
 * Coordinator wiring: the schema.ts table registration is a
 * follow-up — this slice defines `orgCiTrustedPublishers` locally
 * (same table name/columns as migration 0027) so no edit to
 * db/schema.ts is needed here. Move/merge the definition into
 * schema.ts when wiring (identical shape), then delete the local one.
 */

export const orgCiTrustedPublishers = pgTable(
  "org_ci_trusted_publishers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    repo: text("repo").notNull(),
    ref: text("ref").notNull(),
    workflow: text("workflow").notNull().default(""),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("org_ci_trusted_publishers_org_repo_ref_workflow_unique").on(
      table.organizationId,
      table.repo,
      table.ref,
      table.workflow,
    ),
    index("org_ci_trusted_publishers_organization_idx").on(table.organizationId),
  ],
);

export type CiTrustedPublisherRow = typeof orgCiTrustedPublishers.$inferSelect;

export interface CiTrustedPublisher {
  id: string;
  organizationId: string;
  repo: string;
  ref: string;
  workflow: string;
  createdBy: string | null;
  createdAt: Date;
}

export class OidcExchangeError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "OidcExchangeError";
    this.status = status;
    this.code = code;
  }
}

const CI_TOKEN_SCOPES = ["releases:submit"] as const;
const CI_TOKEN_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_CACHE_TTL_MS = 10 * 60 * 1000;

/* ------------------------- trusted publisher CRUD -------------------- */

/** Set app.org_id LOCAL to the current transaction (mirrors tokens.ts). */
async function setOrgGuc(
  tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> },
  orgId: string,
): Promise<void> {
  await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
}

async function auditCi(
  db: Db,
  input: { actor: string; action: string; organizationId: string; summary?: Record<string, unknown> },
): Promise<void> {
  await recordAudit(db, {
    workspaceId: null,
    actor: input.actor,
    action: input.action,
    target: "organization",
    inputSummary: { organizationId: input.organizationId, ...(input.summary ?? {}) },
    result: "ok",
  });
}

function toPublisher(row: CiTrustedPublisherRow): CiTrustedPublisher {
  return {
    id: row.id,
    organizationId: row.organizationId,
    repo: row.repo,
    ref: row.ref,
    workflow: row.workflow,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

function validateRepo(raw: string): string {
  const repo = typeof raw === "string" ? raw.trim() : "";
  const parts = repo.split("/");
  const valid =
    repo.length >= 3 &&
    repo.length <= 200 &&
    parts.length === 2 &&
    parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p) && p !== "." && p !== "..");
  if (!valid) {
    throw new OrgError(422, "validation_failed", "repo must look like owner/repository (for example acme/widgets).", [
      { path: "repo", message: "must be owner/repository" },
    ]);
  }
  return repo;
}

function validateRef(raw: string): string {
  const ref = typeof raw === "string" ? raw.trim() : "";
  if (!ref || ref.length > 300 || /[\s\x00-\x1f\x7f]/.test(ref)) {
    throw new OrgError(422, "validation_failed", "ref must be a git ref such as refs/heads/main (1–300 characters, no spaces).", [
      { path: "ref", message: "must be 1..300 characters without whitespace" },
    ]);
  }
  return ref;
}

function validateWorkflow(raw: string | undefined): string {
  const workflow = typeof raw === "string" ? raw.trim() : "";
  if (workflow.length > 300 || /[\s\x00-\x1f\x7f]/.test(workflow)) {
    throw new OrgError(422, "validation_failed", "workflow must be at most 300 characters without whitespace.", [
      { path: "workflow", message: "must be at most 300 characters without whitespace" },
    ]);
  }
  return workflow;
}

function isUniqueViolation(err: unknown): boolean {
  // Drizzle wraps the pg error: walk the cause chain for code 23505.
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current != null; depth += 1) {
    const record = current as { code?: string; message?: string; cause?: unknown };
    const text = `${record.message ?? ""} ${record.code ?? ""}`;
    if (text.includes("23505") || text.includes("unique")) return true;
    current = record.cause;
  }
  return String(err).includes("23505");
}

/** Owner/admin only; non-members get 404 (no org existence leak). */
async function requireOwnerOrAdmin(db: Db, orgId: string, actorId: string) {
  const member = await getMembership(db, orgId, actorId);
  if (!member) throw new OrgError(404, "not_found", "Organization not found.");
  if (!canEditOrganization(member.role)) {
    throw new OrgError(403, "forbidden", "Only organization owners and admins can manage CI trusted publishers.");
  }
  return member;
}

/** Any member may list; non-members get 404. */
async function requireMember(db: Db, orgId: string, actorId: string): Promise<void> {
  const member = await getMembership(db, orgId, actorId);
  if (!member) throw new OrgError(404, "not_found", "Organization not found.");
}

export interface CreateTrustedPublisherInput {
  orgId: string;
  actorId: string;
  actorEmail: string;
  repo: string;
  ref: string;
  workflow?: string;
}

export async function createTrustedPublisher(
  db: Db,
  input: CreateTrustedPublisherInput,
): Promise<CiTrustedPublisher> {
  await requireOwnerOrAdmin(db, input.orgId, input.actorId);
  const repo = validateRepo(input.repo);
  const ref = validateRef(input.ref);
  const workflow = validateWorkflow(input.workflow);
  try {
    return toPublisher(
      await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await setOrgGuc(tx, input.orgId);
        const [row] = await txDb
          .insert(orgCiTrustedPublishers)
          .values({ organizationId: input.orgId, repo, ref, workflow, createdBy: input.actorId })
          .returning();
        if (!row) throw new OrgError(500, "server_error", "Could not create the trusted publisher.");
        await auditCi(txDb, {
          actor: input.actorEmail,
          action: "organization.ci_trusted_publisher_added",
          organizationId: input.orgId,
          summary: { trustedPublisherId: row.id, repo, ref, workflow },
        });
        return row;
      }),
    );
  } catch (err) {
    if (err instanceof OrgError) throw err;
    if (isUniqueViolation(err)) {
      throw new OrgError(409, "conflict", "That repository, ref, and workflow are already trusted for this organization.");
    }
    throw err;
  }
}

export async function listTrustedPublishers(
  db: Db,
  input: { orgId: string; actorId: string },
): Promise<CiTrustedPublisher[]> {
  await requireMember(db, input.orgId, input.actorId);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const rows = await txDb
      .select()
      .from(orgCiTrustedPublishers)
      .where(eq(orgCiTrustedPublishers.organizationId, input.orgId))
      .orderBy(desc(orgCiTrustedPublishers.createdAt), desc(orgCiTrustedPublishers.id));
    return rows.map(toPublisher);
  });
}

export async function deleteTrustedPublisher(
  db: Db,
  input: { orgId: string; actorId: string; actorEmail: string; publisherId: string },
): Promise<{ deleted: true; id: string }> {
  await requireOwnerOrAdmin(db, input.orgId, input.actorId);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const rows = await txDb
      .select()
      .from(orgCiTrustedPublishers)
      .where(
        and(
          eq(orgCiTrustedPublishers.id, input.publisherId),
          eq(orgCiTrustedPublishers.organizationId, input.orgId),
        ),
      );
    const existing = rows[0];
    if (!existing) throw new OrgError(404, "not_found", "Trusted publisher not found.");
    await txDb
      .delete(orgCiTrustedPublishers)
      .where(eq(orgCiTrustedPublishers.id, existing.id));
    await auditCi(txDb, {
      actor: input.actorEmail,
      action: "organization.ci_trusted_publisher_removed",
      organizationId: input.orgId,
      summary: { trustedPublisherId: existing.id },
    });
    return { deleted: true as const, id: existing.id };
  });
}

/* --------------------------- CI ID token verify ------------------------ */

export interface CiIdTokenClaims {
  sub: string;
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  iat?: number;
  /** GitHub Actions claims (present on GitHub-minted tokens). */
  repository?: string;
  ref?: string;
  workflow_ref?: string;
  job_workflow_ref?: string;
  workflow?: string;
  sha?: string;
  [claim: string]: unknown;
}

export interface VerifyCiIdTokenOptions {
  issuer: string;
  audience: string;
  /** HTTP fetch used for discovery + JWKS (alias: jwksFetch). Default: global fetch. */
  fetchFn?: FetchFn;
  /** Alias for fetchFn (the fetch that retrieves JWKS material). */
  jwksFetch?: FetchFn;
  /** Static JWKS document override — skips HTTP entirely (unit tests). */
  jwks?: unknown;
  /** Static JWKS URI override — skips discovery (unit tests). */
  jwksUri?: string;
  now?: OidcNow;
  /** Tolerate clock skew in seconds (default 0). */
  clockSkewSec?: number;
}

interface DiscoveryCacheEntry {
  jwksUri: string;
  expiresAtMs: number;
}

const discoveryCache = new Map<string, DiscoveryCacheEntry>();

/** Test/ops hook: drop cached discovery documents. */
export function clearCiDiscoveryCache(): void {
  discoveryCache.clear();
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

function isAllowedUrl(url: URL): boolean {
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopbackHostname(url.hostname);
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function fetchSignal(): AbortSignal {
  return AbortSignal.timeout(10_000);
}

async function fetchJson(url: string, fetchFn: FetchFn): Promise<unknown> {
  const parsed = parseUrl(url);
  if (!parsed || !isAllowedUrl(parsed)) {
    throw new OidcExchangeError(401, "oidc_token_invalid", "The CI identity token could not be verified.");
  }
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: fetchSignal(),
    });
  } catch {
    throw new OidcExchangeError(502, "oidc_unavailable", "The identity provider could not be reached.");
  }
  if (!res.ok) {
    throw new OidcExchangeError(502, "oidc_unavailable", "The identity provider could not be reached.");
  }
  try {
    return (await res.json()) as unknown;
  } catch {
    throw new OidcExchangeError(502, "oidc_unavailable", "The identity provider could not be reached.");
  }
}

async function resolveJwksUri(issuer: string, fetchFn: FetchFn, nowMs: number): Promise<string> {
  const normalized = normalizeIssuerUrl(issuer);
  const cached = discoveryCache.get(normalized);
  if (cached && cached.expiresAtMs > nowMs) return cached.jwksUri;
  const doc = await fetchJson(`${normalized}/.well-known/openid-configuration`, fetchFn);
  if (!doc || typeof doc !== "object") {
    throw new OidcExchangeError(502, "oidc_unavailable", "The identity provider could not be reached.");
  }
  const record = doc as Record<string, unknown>;
  if (typeof record.issuer === "string" && record.issuer.trim()) {
    if (normalizeIssuerUrl(record.issuer) !== normalized) {
      throw new OidcExchangeError(401, "oidc_token_invalid", "The CI identity token could not be verified.");
    }
  }
  const jwksUri = typeof record.jwks_uri === "string" ? record.jwks_uri.trim() : "";
  const parsed = parseUrl(jwksUri);
  if (!parsed || !isAllowedUrl(parsed)) {
    throw new OidcExchangeError(502, "oidc_unavailable", "The identity provider could not be reached.");
  }
  discoveryCache.set(normalized, { jwksUri, expiresAtMs: nowMs + DISCOVERY_CACHE_TTL_MS });
  return jwksUri;
}

function jwkList(jwks: unknown): Array<Record<string, unknown>> {
  const raw = Array.isArray(jwks)
    ? jwks
    : jwks && typeof jwks === "object"
      ? (jwks as { keys?: unknown }).keys
      : undefined;
  if (!Array.isArray(raw)) return [];
  return raw.filter((k): k is Record<string, unknown> => Boolean(k) && typeof k === "object");
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("not an object");
  }
  return parsed as Record<string, unknown>;
}

function invalidToken(): OidcExchangeError {
  return new OidcExchangeError(401, "oidc_token_invalid", "The CI identity token could not be verified.");
}

/**
 * Verify a CI-minted OIDC ID token: RS256 signature against the
 * issuer's JWKS (discovery cached 10 minutes), exact issuer,
 * audience membership, and exp/nbf against `now`. Returns the full
 * claims (GitHub repository/ref/workflow claims included).
 */
export async function verifyCiIdToken(
  idToken: string,
  options: VerifyCiIdTokenOptions,
): Promise<CiIdTokenClaims> {
  const nowMs = resolveNowMs(options.now);
  const parts = typeof idToken === "string" ? idToken.split(".") : [];
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) throw invalidToken();
  const [headerSeg, payloadSeg, signatureSeg] = parts as [string, string, string];

  let header: Record<string, unknown>;
  try {
    header = decodeJsonSegment(headerSeg);
  } catch {
    throw invalidToken();
  }
  if (header.alg !== "RS256") throw invalidToken();
  const kid = header.kid;
  if (typeof kid !== "string" || !kid) throw invalidToken();

  let jwks: unknown = options.jwks;
  if (jwks === undefined) {
    const fetchFn: FetchFn = options.jwksFetch ?? options.fetchFn ?? ((input, init) => fetch(input, init));
    const jwksUri = options.jwksUri ?? (await resolveJwksUri(options.issuer, fetchFn, nowMs));
    jwks = await fetchJson(jwksUri, fetchFn);
  }
  const jwk = jwkList(jwks).find((k) => k.kid === kid);
  if (!jwk) throw invalidToken();
  if (jwk.kty !== undefined && jwk.kty !== "RSA") throw invalidToken();
  if (typeof jwk.n !== "string" || typeof jwk.e !== "string") throw invalidToken();

  let publicKey;
  try {
    publicKey = createPublicKey({ key: jwk as unknown as JsonWebKey, format: "jwk" });
  } catch {
    throw invalidToken();
  }
  let signatureValid = false;
  try {
    signatureValid = cryptoVerify(
      "RSA-SHA256",
      Buffer.from(`${headerSeg}.${payloadSeg}`, "utf8"),
      publicKey,
      Buffer.from(signatureSeg, "base64url"),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) throw invalidToken();

  let payload: Record<string, unknown>;
  try {
    payload = decodeJsonSegment(payloadSeg);
  } catch {
    throw invalidToken();
  }

  if (
    typeof payload.iss !== "string" ||
    normalizeIssuerUrl(payload.iss) !== normalizeIssuerUrl(options.issuer)
  ) {
    throw invalidToken();
  }
  const audOk =
    payload.aud === options.audience ||
    (Array.isArray(payload.aud) && payload.aud.some((a) => a === options.audience));
  if (!audOk) throw invalidToken();

  const skewMs = Math.max(0, options.clockSkewSec ?? 0) * 1000;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) throw invalidToken();
  if (payload.exp * 1000 <= nowMs - skewMs) throw invalidToken();
  if (typeof payload.nbf === "number" && payload.nbf * 1000 > nowMs + skewMs) throw invalidToken();

  if (typeof payload.sub !== "string" || !payload.sub) throw invalidToken();

  const claims: CiIdTokenClaims = {
    ...(payload as CiIdTokenClaims),
    sub: payload.sub,
    iss: payload.iss,
    aud: payload.aud as string | string[],
    exp: payload.exp,
  };
  return claims;
}

/* ------------------------------ exchange ------------------------------- */

export interface CiProvenance {
  repo: string;
  ref: string;
  workflowRef: string;
  subject: string;
  sha: string | null;
}

export interface ExchangeCiTokenInput {
  organizationId: string;
  idToken: string;
  config: OidcConfig;
  /** Audience override; defaults to config.clientId. */
  audience?: string;
  fetchFn?: FetchFn;
  jwksFetch?: FetchFn;
  jwks?: unknown;
  jwksUri?: string;
  now?: OidcNow;
}

export interface ExchangeCiTokenResult {
  /** Plaintext API token — shown once, never logged. */
  token: string;
  expiresAt: Date;
  scopes: string[];
  provenance: CiProvenance;
}

function claimString(claims: CiIdTokenClaims, key: string): string {
  const value = claims[key];
  return typeof value === "string" ? value : "";
}

function matchesAllowlist(row: CiTrustedPublisherRow, claims: CiIdTokenClaims): boolean {
  if (claimString(claims, "repository") !== row.repo) return false;
  if (claimString(claims, "ref") !== row.ref) return false;
  if (row.workflow === "") return true;
  const workflowRef = claimString(claims, "workflow_ref");
  const jobWorkflowRef = claimString(claims, "job_workflow_ref");
  const workflow = claimString(claims, "workflow");
  return (
    (workflowRef !== "" && workflowRef.includes(row.workflow)) ||
    (jobWorkflowRef !== "" && jobWorkflowRef.includes(row.workflow)) ||
    workflow === row.workflow
  );
}

/**
 * Exchange a verified CI ID token for a short-lived scoped API
 * token. Throws OidcExchangeError 401 `oidc_token_invalid` for any
 * verification failure (generic) and 403 `trusted_publisher_no_match`
 * when no allowlist row matches (also generic).
 */
export async function exchangeCiToken(
  db: Db,
  input: ExchangeCiTokenInput,
): Promise<ExchangeCiTokenResult> {
  const nowMs = resolveNowMs(input.now);
  const claims = await verifyCiIdToken(input.idToken, {
    issuer: input.config.issuerUrl,
    audience: input.audience ?? input.config.clientId,
    fetchFn: input.fetchFn,
    jwksFetch: input.jwksFetch,
    jwks: input.jwks,
    jwksUri: input.jwksUri,
    now: input.now,
  });

  const allowlist = await db
    .select()
    .from(orgCiTrustedPublishers)
    .where(eq(orgCiTrustedPublishers.organizationId, input.organizationId));
  const matched = allowlist.find((row) => matchesAllowlist(row, claims));
  if (!matched) {
    throw new OidcExchangeError(
      403,
      "trusted_publisher_no_match",
      "This CI identity is not trusted for this organization.",
    );
  }

  // created_by attribution: allowlist creator, else earliest org owner.
  let createdBy = matched.createdBy;
  if (!createdBy) {
    const owners = await db
      .select({ userId: organizationMembers.userId })
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, input.organizationId),
          eq(organizationMembers.role, "owner"),
        ),
      )
      .orderBy(organizationMembers.createdAt);
    createdBy = owners[0]?.userId ?? null;
  }
  if (!createdBy) {
    throw new OidcExchangeError(500, "server_error", "Something went wrong. Please try again.");
  }

  const plaintext = `ask_live_${randomBytes(32).toString("base64url")}`;
  const tokenHash = createHash("sha256").update(plaintext).digest("hex");
  const expiresAt = new Date(nowMs + CI_TOKEN_TTL_MS);
  const scopes: string[] = [...CI_TOKEN_SCOPES];

  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.organizationId);
    await txDb.insert(apiTokens).values({
      organizationId: input.organizationId,
      name: "ci-trusted-publishing",
      tokenHash,
      scopes,
      createdBy,
      expiresAt,
    });
    await auditCi(txDb, {
      actor: "ci-trusted-publishing",
      action: "organization.ci_token_exchanged",
      organizationId: input.organizationId,
      summary: {
        repository: claimString(claims, "repository"),
        ref: claimString(claims, "ref"),
        workflowRef:
          claimString(claims, "workflow_ref") ||
          claimString(claims, "job_workflow_ref") ||
          claimString(claims, "workflow"),
        sha: claimString(claims, "sha"),
        expiresAt: expiresAt.toISOString(),
      },
    });
  });

  return {
    token: plaintext,
    expiresAt,
    scopes,
    provenance: {
      repo: claimString(claims, "repository"),
      ref: claimString(claims, "ref"),
      workflowRef:
        claimString(claims, "workflow_ref") ||
        claimString(claims, "job_workflow_ref") ||
        claimString(claims, "workflow"),
      subject: claims.sub,
      sha: claimString(claims, "sha") || null,
    },
  };
}
