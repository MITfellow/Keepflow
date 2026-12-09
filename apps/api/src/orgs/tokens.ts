import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import { apiTokens } from "../db/schema.js";
import {
  OrgError,
  encodeCursor,
  getMembership,
  normalizeLimit,
  parseCursor,
} from "./service.js";

/**
 * Scoped API tokens (D1b, ADR-0008 closed scope set).
 *
 * Minting is owner-only: only the organization owner may create or
 * revoke tokens (non-members get 404 so org existence never leaks;
 * members with a lesser role get 403). Only the SHA-256 hash of the
 * plaintext (`ask_live_…`) is stored; the plaintext is returned once
 * from mintToken and is never written to audit logs.
 *
 * `verifyToken` is the D7+ authentication seam: it resolves a
 * presented plaintext to {tokenId, organizationId, scopes, createdBy}
 * or null (unknown / revoked / expired), best-effort updating
 * last_used_at. Callers gate scopes from the returned set.
 */

export const TOKEN_SCOPES = [
  "agents:read",
  "agents:write",
  "releases:submit",
  "analytics:read",
  "finance:read",
  "support:write",
  "webhooks:manage",
  "audit:read",
  "runs:execute",
] as const;

export type TokenScope = (typeof TOKEN_SCOPES)[number];

export function isTokenScope(value: unknown): value is TokenScope {
  return typeof value === "string" && (TOKEN_SCOPES as readonly string[]).includes(value);
}

export type ApiTokenRow = typeof apiTokens.$inferSelect;

/** Token fields safe to expose: everything except the stored hash. */
export interface ApiTokenMetadata {
  id: string;
  organizationId: string;
  name: string;
  scopes: string[];
  createdBy: string;
  expiresAt: Date;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VerifiedToken {
  tokenId: string;
  organizationId: string;
  scopes: string[];
  createdBy: string;
}

const DEFAULT_EXPIRY_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000;

function toMetadata(row: ApiTokenRow): ApiTokenMetadata {
  return {
    id: row.id,
    organizationId: row.organizationId,
    name: row.name,
    scopes: row.scopes,
    createdBy: row.createdBy,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Set app.org_id LOCAL to the current transaction (mirrors service.ts). */
async function setOrgGuc(
  tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> },
  orgId: string,
): Promise<void> {
  await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
}

async function auditToken(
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

/**
 * Resolve membership and require the owner role. Non-members (and
 * missing/disabled memberships) get 404, matching service.ts; members
 * with a lesser role get 403.
 */
async function requireOwner(db: Db, orgId: string, actorId: string): Promise<void> {
  const member = await getMembership(db, orgId, actorId);
  if (!member) throw new OrgError(404, "not_found", "Organization not found.");
  if (member.role !== "owner") {
    throw new OrgError(403, "forbidden", "Only the organization owner can mint or revoke API tokens.");
  }
}

/** Any member may list tokens; non-members get 404 (no existence leak). */
async function requireMember(db: Db, orgId: string, actorId: string): Promise<void> {
  const member = await getMembership(db, orgId, actorId);
  if (!member) throw new OrgError(404, "not_found", "Organization not found.");
}

function validateName(raw: string): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > 120) {
    throw new OrgError(422, "validation_failed", "A token name (1–120 characters) is required.", [
      { path: "name", message: "must be 1..120 characters" },
    ]);
  }
  return name;
}

function validateScopes(raw: readonly unknown[]): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new OrgError(422, "validation_failed", "At least one scope is required.", [
      { path: "scopes", message: "must name at least one scope" },
    ]);
  }
  const unknown = raw.filter((s) => !isTokenScope(s));
  if (unknown.length > 0) {
    throw new OrgError(
      422,
      "validation_failed",
      `Unknown token scope(s): ${unknown.map((s) => String(s)).join(", ")}.`,
      [{ path: "scopes", message: `unknown scopes: ${unknown.map((s) => String(s)).join(", ")}` }],
    );
  }
  return [...new Set(raw as string[])];
}

function resolveExpiry(raw: Date | string | undefined, now: number): Date {
  if (raw === undefined) return new Date(now + DEFAULT_EXPIRY_MS);
  const expiresAt = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now) {
    throw new OrgError(422, "validation_failed", "expiresAt must be a future date-time.", [
      { path: "expiresAt", message: "must be a future date-time" },
    ]);
  }
  if (expiresAt.getTime() > now + MAX_EXPIRY_MS) {
    throw new OrgError(422, "validation_failed", "Tokens may expire at most 365 days from creation.", [
      { path: "expiresAt", message: "must be at most 365 days from now" },
    ]);
  }
  return expiresAt;
}

export interface MintTokenInput {
  orgId: string;
  actorId: string;
  actorEmail: string;
  name: string;
  scopes: readonly string[];
  /** Optional expiry (Date or ISO string); default now + 90 days, max now + 365 days. */
  expiresAt?: Date | string;
}

/**
 * Mint a scoped API token (owner only). Returns token metadata plus
 * the plaintext secret — the only place the plaintext ever appears.
 * Only its SHA-256 hash is stored (and neither the hash nor the
 * plaintext is written to the audit log).
 */
export async function mintToken(
  db: Db,
  input: MintTokenInput,
): Promise<{ token: ApiTokenMetadata; plaintext: string }> {
  await requireOwner(db, input.orgId, input.actorId);
  const name = validateName(input.name);
  const scopes = validateScopes(input.scopes);
  const expiresAt = resolveExpiry(input.expiresAt, Date.now());
  const plaintext = `ask_live_${randomBytes(32).toString("base64url")}`;
  const tokenHash = createHash("sha256").update(plaintext).digest("hex");
  const row = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const [inserted] = await txDb
      .insert(apiTokens)
      .values({
        organizationId: input.orgId,
        name,
        tokenHash,
        scopes,
        createdBy: input.actorId,
        expiresAt,
      })
      .returning();
    if (!inserted) throw new OrgError(500, "server_error", "Could not create the API token.");
    await auditToken(txDb, {
      actor: input.actorEmail,
      action: "organization.token_minted",
      organizationId: input.orgId,
      summary: { tokenId: inserted.id, scopes },
    });
    return inserted;
  });
  return { token: toMetadata(row), plaintext };
}

/** List token metadata for an org (any member), cursor paginated, newest first. */
export async function listTokens(
  db: Db,
  input: { orgId: string; actorId: string; cursor?: string; limit?: number },
): Promise<{ items: ApiTokenMetadata[]; nextCursor: string | null; hasMore: boolean }> {
  await requireMember(db, input.orgId, input.actorId);
  const limit = normalizeLimit(input.limit);
  const cursor = parseCursor(input.cursor);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const rows = await txDb
      .select()
      .from(apiTokens)
      .where(
        and(
          eq(apiTokens.organizationId, input.orgId),
          cursor
            ? sql`(${apiTokens.createdAt}, ${apiTokens.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(apiTokens.createdAt), desc(apiTokens.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toMetadata),
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
      hasMore: rows.length > limit,
    };
  });
}

/**
 * Revoke a token (owner only). Idempotent: revoking an already-revoked
 * token returns its current metadata without a second audit row.
 * Tokens belonging to another org are 404 (no cross-org leak).
 */
export async function revokeToken(
  db: Db,
  input: { orgId: string; actorId: string; actorEmail: string; tokenId: string },
): Promise<ApiTokenMetadata> {
  await requireOwner(db, input.orgId, input.actorId);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const rows = await txDb
      .select()
      .from(apiTokens)
      .where(and(eq(apiTokens.id, input.tokenId), eq(apiTokens.organizationId, input.orgId)));
    const existing = rows[0];
    if (!existing) throw new OrgError(404, "not_found", "API token not found.");
    if (existing.revokedAt) return toMetadata(existing);
    const [updated] = await txDb
      .update(apiTokens)
      .set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(eq(apiTokens.id, existing.id))
      .returning();
    if (!updated) throw new OrgError(500, "server_error", "Could not revoke the API token.");
    await auditToken(txDb, {
      actor: input.actorEmail,
      action: "organization.token_revoked",
      organizationId: input.orgId,
      summary: { tokenId: updated.id },
    });
    return toMetadata(updated);
  });
}

/**
 * Verify a presented plaintext token (D7+ auth seam). Returns the
 * token's org/scopes/creator, or null when the token is unknown,
 * revoked, or expired. A successful verification best-effort updates
 * last_used_at; a failure there never fails verification.
 */
export async function verifyToken(db: Db, plaintext: string): Promise<VerifiedToken | null> {
  if (typeof plaintext !== "string" || plaintext.length === 0) return null;
  const tokenHash = createHash("sha256").update(plaintext).digest("hex");
  const rows = await db.select().from(apiTokens).where(eq(apiTokens.tokenHash, tokenHash));
  const row = rows[0];
  if (!row) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt.getTime() < Date.now()) return null;
  try {
    await db
      .update(apiTokens)
      .set({ lastUsedAt: new Date(), updatedAt: new Date() })
      .where(eq(apiTokens.id, row.id));
  } catch {
    // Best-effort usage tracking: never fail verification on update error.
  }
  return {
    tokenId: row.id,
    organizationId: row.organizationId,
    scopes: row.scopes,
    createdBy: row.createdBy,
  };
}
