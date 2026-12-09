import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { OrgRole } from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  agreements,
  agreementAcceptances,
  organizations,
  organizationMembers,
  organizationInvitations,
  organizationDomains,
  users,
} from "../db/schema.js";
import {
  checkDomain,
  type DomainCheckResult,
  type DomainVerificationDeps,
  type DomainVerificationRecord,
} from "../verification/domain.js";

/**
 * Organization tenancy service (D1 core, ADR-0010).
 *
 * Organizations are a publisher tenant layered BESIDE consumer
 * workspaces: org authorization uses organization_members roles only —
 * a workspace role NEVER satisfies an org check (no dual-read fallback).
 *
 * Cross-tenant reads return 404 (OrgError not_found) so existence does
 * not leak; an authenticated member with an insufficient role gets 403.
 *
 * RLS: org-scoped mutations/reads run in a transaction that sets the
 * app.org_id GUC LOCAL to that transaction (set_config(..., true)) once
 * the org id is known, so the migration-0017 policies filter in depth.
 * Membership resolution itself runs with the GUC unset (the 0017
 * policies are lax-by-default when unset, which preserves behavior on
 * legacy paths); the service-layer checks above remain authoritative.
 *
 * Audit: mutations write hash-chained audit rows (workspaceId null;
 * organizationId carried in the safe input summary — audit_events has
 * no organization_id column until a later migration).
 */

export class OrgError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: Array<{ path: string; message: string }>;
  constructor(
    status: number,
    code: string,
    detail: string,
    fields?: Array<{ path: string; message: string }>,
  ) {
    super(detail);
    this.name = "OrgError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export type OrgRow = typeof organizations.$inferSelect;
export type OrgMemberRow = typeof organizationMembers.$inferSelect;
export type OrgInvitationRow = typeof organizationInvitations.$inferSelect;
export type OrgDomainRow = typeof organizationDomains.$inferSelect;

export const ORG_ROLES: readonly OrgRole[] = [
  "owner",
  "admin",
  "developer",
  "analyst",
  "support",
  "billing",
  "readonly",
];

export function isOrgRole(value: unknown): value is OrgRole {
  return typeof value === "string" && (ORG_ROLES as readonly string[]).includes(value);
}

/** Org settings (name/country/type, not closure) and member admin. */
export function canEditOrganization(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

/** Invite/add members (assignment guards below restrict owner/admin roles). */
export function canManageMembers(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

/**
 * Only Owners manage Owners/Admins: an admin may assign/manage only
 * roles below admin, and may never touch an existing owner/admin member.
 */
export function canAssignRole(actorRole: OrgRole, targetRole: OrgRole): boolean {
  if (actorRole === "owner") return true;
  if (actorRole === "admin") return targetRole !== "owner" && targetRole !== "admin";
  return false;
}

export function canManageMember(
  actorRole: OrgRole,
  existingRole: OrgRole,
  newRole?: OrgRole,
): boolean {
  if (actorRole === "owner") return true;
  if (actorRole === "admin") {
    if (existingRole === "owner" || existingRole === "admin") return false;
    if (newRole && (newRole === "owner" || newRole === "admin")) return false;
    return true;
  }
  return false;
}

const SLUG_RE = /^[a-z0-9-]{2,60}$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function slugifyName(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  if (base.length >= 2) return base;
  return `org-${randomBytes(3).toString("hex")}`;
}

export function normalizeCountry(raw: string | undefined): string {
  if (raw === undefined) return "IN";
  if (!COUNTRY_RE.test(raw)) {
    throw new OrgError(422, "validation_failed", "Country must be a two-letter code such as US or IN.", [
      { path: "countryRegion", message: "must be a two-letter country code" },
    ]);
  }
  return raw.toUpperCase();
}

export function normalizeDomain(raw: string): string {
  const domain = raw.trim().toLowerCase().replace(/\.$/, "");
  const labels = domain.split(".");
  const valid =
    domain.length >= 4 &&
    domain.length <= 253 &&
    labels.length >= 2 &&
    labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) &&
    /^[a-z]{2,}$/.test(labels[labels.length - 1] ?? "");
  if (!valid) {
    throw new OrgError(
      422,
      "validation_failed",
      "Enter a domain like example.com — no scheme, port, or path.",
      [{ path: "domain", message: "must be a bare domain name" }],
    );
  }
  return domain;
}

type Cursor = { createdAt: string; id: string };

export function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(JSON.stringify({ createdAt: row.createdAt.toISOString(), id: row.id })).toString(
    "base64url",
  );
}

export function parseCursor(raw: string | undefined): Cursor | undefined {
  if (raw === undefined || raw === "") return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Cursor;
    if (
      typeof parsed.createdAt !== "string" ||
      typeof parsed.id !== "string" ||
      Number.isNaN(Date.parse(parsed.createdAt))
    ) {
      throw new Error("bad cursor");
    }
    return parsed;
  } catch {
    throw new OrgError(422, "validation_failed", "The pagination cursor is invalid. Start from the first page.", [
      { path: "cursor", message: "invalid cursor" },
    ]);
  }
}

export function normalizeLimit(raw: number | undefined): number {
  if (raw === undefined) return 20;
  if (!Number.isInteger(raw) || raw < 1 || raw > 100) {
    throw new OrgError(422, "validation_failed", "limit must be an integer between 1 and 100.", [
      { path: "limit", message: "must be 1..100" },
    ]);
  }
  return raw;
}

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ""}` : String(err);
  return msg.includes("23505") || msg.includes("unique");
}

/** Set app.org_id LOCAL to the current transaction (RLS defence in depth). */
async function setOrgGuc(
  tx: { execute: (query: ReturnType<typeof sql>) => Promise<unknown> },
  orgId: string,
): Promise<void> {
  await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
}

async function audit(
  db: Db,
  input: { actor: string; action: string; organizationId?: string; summary?: Record<string, unknown>; result?: string },
): Promise<void> {
  await recordAudit(db, {
    workspaceId: null,
    actor: input.actor,
    action: input.action,
    target: "organization",
    inputSummary: {
      ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      ...(input.summary ?? {}),
    },
    result: input.result ?? "ok",
  });
}

/**
 * Resolve the caller's enabled membership. Returns null when the org
 * does not exist, the user is not a member, or membership is disabled —
 * callers map null to 404 (no existence leak across orgs).
 */
export async function getMembership(
  db: Db,
  orgId: string,
  userId: string,
): Promise<OrgMemberRow | null> {
  const rows = await db
    .select()
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, orgId),
        eq(organizationMembers.userId, userId),
        isNull(organizationMembers.disabledAt),
      ),
    );
  return rows[0] ?? null;
}

async function requireMembership(db: Db, orgId: string, userId: string): Promise<OrgMemberRow> {
  const member = await getMembership(db, orgId, userId);
  if (!member) throw new OrgError(404, "not_found", "Organization not found.");
  return member;
}

function requireRole(member: OrgMemberRow, allowed: (role: OrgRole) => boolean, detail: string): OrgRole {
  if (!allowed(member.role)) throw new OrgError(403, "forbidden", detail);
  return member.role;
}

async function ownerCount(db: Db, orgId: string): Promise<number> {
  const rows = await db
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, orgId),
        eq(organizationMembers.role, "owner"),
        isNull(organizationMembers.disabledAt),
      ),
    );
  return rows.length;
}

export interface CreateOrganizationInput {
  actorId: string;
  actorEmail: string;
  name: string;
  slug?: string;
  countryRegion?: string;
  type?: string;
  /** Optional public profile blurb (≤500 chars); empty stores null. */
  description?: string;
}

/** Create an organization; the creator becomes its first owner. */
export async function createOrganization(
  db: Db,
  input: CreateOrganizationInput,
): Promise<{ organization: OrgRow; role: OrgRole }> {
  const name = input.name.trim();
  if (!name || name.length > 120) {
    throw new OrgError(422, "validation_failed", "An organization name (1–120 characters) is required.", [
      { path: "name", message: "must be 1..120 characters" },
    ]);
  }
  const countryRegion = normalizeCountry(input.countryRegion);
  const type = (input.type ?? "company").trim();
  if (!type || type.length > 60) {
    throw new OrgError(422, "validation_failed", "Type must be 1–60 characters.", [
      { path: "type", message: "must be 1..60 characters" },
    ]);
  }
  const descriptionRaw = input.description?.trim() ?? "";
  if (descriptionRaw.length > 500) {
    throw new OrgError(422, "validation_failed", "Description must be at most 500 characters.", [
      { path: "description", message: "must be at most 500 characters" },
    ]);
  }
  const description = descriptionRaw.length > 0 ? descriptionRaw : null;
  let slug: string;
  if (input.slug !== undefined) {
    if (!SLUG_RE.test(input.slug)) {
      throw new OrgError(422, "validation_failed", "Slug must be 2–60 lowercase letters, digits, or hyphens.", [
        { path: "slug", message: "must match [a-z0-9-]{2,60}" },
      ]);
    }
    slug = input.slug;
  } else {
    slug = slugifyName(name);
  }

  try {
    return await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      // Derived slugs de-collide deterministically; an explicit slug is
      // authoritative and conflicts surface as 409 slug_taken.
      let candidate = slug;
      if (input.slug === undefined) {
        for (let n = 2; n <= 50; n += 1) {
          const taken = await txDb
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.slug, candidate));
          if (taken.length === 0) break;
          const suffix = `-${n}`;
          candidate = `${slug.slice(0, 60 - suffix.length)}${suffix}`;
        }
      } else {
        const taken = await txDb
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.slug, candidate));
        if (taken.length > 0) {
          throw new OrgError(409, "slug_taken", "That organization slug is already taken. Choose another.");
        }
      }
      const [org] = await txDb
        .insert(organizations)
        .values({ slug: candidate, name, countryRegion, type, description, createdBy: input.actorId })
        .returning();
      if (!org) throw new OrgError(500, "server_error", "Could not create the organization.");
      await setOrgGuc(tx, org.id);
      await txDb
        .insert(organizationMembers)
        .values({ organizationId: org.id, userId: input.actorId, role: "owner" });
      await audit(txDb, {
        actor: input.actorEmail,
        action: "organization.created",
        organizationId: org.id,
        summary: { slug: candidate },
      });
      return { organization: org, role: "owner" as OrgRole };
    });
  } catch (err) {
    if (err instanceof OrgError) throw err;
    if (isUniqueViolation(err)) {
      throw new OrgError(409, "slug_taken", "That organization slug is already taken. Choose another.");
    }
    throw err;
  }
}

/** The caller's organizations (memberships), newest first, cursor paginated. */
export async function listMyMemberships(
  db: Db,
  userId: string,
  opts: { cursor?: string; limit?: number } = {},
): Promise<{
  items: Array<{ organization: OrgRow; role: OrgRole; joinedAt: Date }>;
  nextCursor: string | null;
  hasMore: boolean;
}> {
  const limit = normalizeLimit(opts.limit);
  const cursor = parseCursor(opts.cursor);
  const rows = await db
    .select({ organization: organizations, role: organizationMembers.role, joinedAt: organizationMembers.createdAt, memberId: organizationMembers.id, memberCreatedAt: organizationMembers.createdAt })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizationMembers.organizationId, organizations.id))
    .where(
      and(
        eq(organizationMembers.userId, userId),
        isNull(organizationMembers.disabledAt),
        cursor
          ? sql`(${organizationMembers.createdAt}, ${organizationMembers.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(organizationMembers.createdAt), desc(organizationMembers.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({ organization: r.organization, role: r.role, joinedAt: r.joinedAt })),
    nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: last.memberCreatedAt, id: last.memberId }) : null,
    hasMore: rows.length > limit,
  };
}

/** Get one organization for a member (non-members get 404). */
export async function getOrganization(
  db: Db,
  orgId: string,
  userId: string,
): Promise<{ organization: OrgRow; role: OrgRole }> {
  const member = await requireMembership(db, orgId, userId);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, orgId);
    const rows = await txDb.select().from(organizations).where(eq(organizations.id, orgId));
    const org = rows[0];
    if (!org) throw new OrgError(404, "not_found", "Organization not found.");
    return { organization: org, role: member.role };
  });
}

export interface UpdateOrganizationInput {
  orgId: string;
  actorId: string;
  actorEmail: string;
  patch: {
    name?: string;
    countryRegion?: string;
    type?: string;
    status?: "active" | "closed";
    /** ≤500 chars; empty string clears the description. */
    description?: string;
  };
  ifMatch?: number;
}

/**
 * Patch org settings (owner/admin). Closing (status change) is
 * owner-only. If-Match, when supplied, must equal the current version
 * (412 otherwise); the version increments on every successful patch.
 */
export async function updateOrganization(
  db: Db,
  input: UpdateOrganizationInput,
): Promise<{ organization: OrgRow; role: OrgRole }> {
  const member = await requireMembership(db, input.orgId, input.actorId);
  requireRole(member, canEditOrganization, "Only organization owners and admins can change these settings.");
  const patch = input.patch;
  if (patch.name !== undefined && (!patch.name.trim() || patch.name.trim().length > 120)) {
    throw new OrgError(422, "validation_failed", "Name must be 1–120 characters.", [
      { path: "name", message: "must be 1..120 characters" },
    ]);
  }
  if (patch.type !== undefined && (!patch.type.trim() || patch.type.trim().length > 60)) {
    throw new OrgError(422, "validation_failed", "Type must be 1–60 characters.", [
      { path: "type", message: "must be 1..60 characters" },
    ]);
  }
  if (patch.description !== undefined && patch.description.trim().length > 500) {
    throw new OrgError(422, "validation_failed", "Description must be at most 500 characters.", [
      { path: "description", message: "must be at most 500 characters" },
    ]);
  }
  const countryRegion = patch.countryRegion !== undefined ? normalizeCountry(patch.countryRegion) : undefined;

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const rows = await txDb.select().from(organizations).where(eq(organizations.id, input.orgId));
    const org = rows[0];
    if (!org) throw new OrgError(404, "not_found", "Organization not found.");
    if (input.ifMatch !== undefined && input.ifMatch !== org.version) {
      throw new OrgError(
        412,
        "precondition_failed",
        "This organization changed since you loaded it (stale version). Reload and try again.",
      );
    }
    if (patch.status !== undefined && patch.status !== org.status && member.role !== "owner") {
      throw new OrgError(403, "forbidden", "Only the organization owner can close or reopen the organization.");
    }
    const next = {
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(countryRegion !== undefined ? { countryRegion } : {}),
      ...(patch.type !== undefined ? { type: patch.type.trim() } : {}),
      ...(patch.description !== undefined
        ? { description: patch.description.trim() || null }
        : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt: new Date(),
      version: org.version + 1,
    };
    const [updated] = await txDb
      .update(organizations)
      .set(next)
      .where(eq(organizations.id, org.id))
      .returning();
    if (!updated) throw new OrgError(500, "server_error", "Could not update the organization.");
    await audit(txDb, {
      actor: input.actorEmail,
      action: "organization.updated",
      organizationId: org.id,
      summary: {
        ...(patch.name !== undefined ? { name: updated.name } : {}),
        ...(patch.status !== undefined ? { status: updated.status } : {}),
      },
    });
    return { organization: updated, role: member.role };
  });
}

/** List enabled members of an org (any member), cursor paginated. */
export async function listMembers(
  db: Db,
  orgId: string,
  userId: string,
  opts: { cursor?: string; limit?: number } = {},
): Promise<{
  items: Array<{
    id: string;
    userId: string;
    email: string;
    name: string;
    role: OrgRole;
    joinedAt: Date;
    createdAt: Date;
  }>;
  nextCursor: string | null;
  hasMore: boolean;
}> {
  await requireMembership(db, orgId, userId);
  const limit = normalizeLimit(opts.limit);
  const cursor = parseCursor(opts.cursor);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, orgId);
    const rows = await txDb
      .select({ member: organizationMembers, email: users.email, name: users.name })
      .from(organizationMembers)
      .innerJoin(users, eq(organizationMembers.userId, users.id))
      .where(
        and(
          eq(organizationMembers.organizationId, orgId),
          isNull(organizationMembers.disabledAt),
          cursor
            ? sql`(${organizationMembers.createdAt}, ${organizationMembers.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(organizationMembers.createdAt), desc(organizationMembers.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.member.id,
        userId: r.member.userId,
        email: r.email,
        name: r.name,
        role: r.member.role,
        joinedAt: r.member.createdAt,
        createdAt: r.member.createdAt,
      })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.member) : null,
      hasMore: rows.length > limit,
    };
  });
}

/** Directly add an existing user as a member (owner/admin; role guards apply). */
export async function addMember(
  db: Db,
  input: { orgId: string; actorId: string; actorEmail: string; userId: string; role: OrgRole },
): Promise<OrgMemberRow> {
  const member = await requireMembership(db, input.orgId, input.actorId);
  requireRole(member, canManageMembers, "Only organization owners and admins can add members.");
  if (!canAssignRole(member.role, input.role)) {
    throw new OrgError(403, "forbidden", "Only the organization owner can grant the owner or admin role.");
  }
  const target = await db.select({ id: users.id }).from(users).where(eq(users.id, input.userId));
  if (target.length === 0) throw new OrgError(404, "not_found", "User not found.");
  try {
    return await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await setOrgGuc(tx, input.orgId);
      const [row] = await txDb
        .insert(organizationMembers)
        .values({ organizationId: input.orgId, userId: input.userId, role: input.role })
        .returning();
      if (!row) throw new OrgError(500, "server_error", "Could not add the member.");
      await audit(txDb, {
        actor: input.actorEmail,
        action: "organization.member_added",
        organizationId: input.orgId,
        summary: { userId: input.userId, role: input.role },
      });
      return row;
    });
  } catch (err) {
    if (err instanceof OrgError) throw err;
    if (isUniqueViolation(err)) {
      throw new OrgError(409, "conflict", "That user is already a member of this organization.");
    }
    throw err;
  }
}

/**
 * Invite by email (7-day expiry). The bearer token is returned once to
 * the caller (it travels by email in production; email sending is not
 * configured here, so responses carry emailSent=false); only its
 * SHA-256 hash is stored. Re-inviting the same email revokes the prior
 * live invitation (resend).
 */
export async function inviteMember(
  db: Db,
  input: { orgId: string; actorId: string; actorEmail: string; email: string; role: OrgRole },
): Promise<{ invitation: OrgInvitationRow; token: string }> {
  const member = await requireMembership(db, input.orgId, input.actorId);
  requireRole(member, canManageMembers, "Only organization owners and admins can invite members.");
  if (input.role === "owner") {
    throw new OrgError(422, "validation_failed", "Invitations cannot grant the owner role. Add the person as a member directly instead.", [
      { path: "role", message: "owner is not an invitable role" },
    ]);
  }
  if (!canAssignRole(member.role, input.role)) {
    throw new OrgError(403, "forbidden", "Only the organization owner can grant the owner or admin role.");
  }
  const email = input.email.trim().toLowerCase();
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
  const invitation = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    await txDb
      .update(organizationInvitations)
      .set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(organizationInvitations.organizationId, input.orgId),
          eq(organizationInvitations.email, email),
          isNull(organizationInvitations.revokedAt),
          isNull(organizationInvitations.acceptedAt),
        ),
      );
    const [row] = await txDb
      .insert(organizationInvitations)
      .values({
        organizationId: input.orgId,
        email,
        role: input.role,
        tokenHash: createHash("sha256").update(token).digest("hex"),
        invitedBy: input.actorId,
        expiresAt,
      })
      .returning();
    if (!row) throw new OrgError(500, "server_error", "Could not create the invitation.");
    await audit(txDb, {
      actor: input.actorEmail,
      action: "organization.invitation_created",
      organizationId: input.orgId,
      summary: { email, role: input.role },
    });
    return row;
  });
  return { invitation, token };
}

/** Pending (live) invitations for an org (owner/admin), cursor paginated. */
export async function listInvitations(
  db: Db,
  orgId: string,
  userId: string,
  opts: { cursor?: string; limit?: number } = {},
): Promise<{ items: OrgInvitationRow[]; nextCursor: string | null; hasMore: boolean }> {
  const member = await requireMembership(db, orgId, userId);
  requireRole(member, canManageMembers, "Only organization owners and admins can list invitations.");
  const limit = normalizeLimit(opts.limit);
  const cursor = parseCursor(opts.cursor);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, orgId);
    const rows = await txDb
      .select()
      .from(organizationInvitations)
      .where(
        and(
          eq(organizationInvitations.organizationId, orgId),
          isNull(organizationInvitations.revokedAt),
          isNull(organizationInvitations.acceptedAt),
          cursor
            ? sql`(${organizationInvitations.createdAt}, ${organizationInvitations.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(organizationInvitations.createdAt), desc(organizationInvitations.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page,
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
      hasMore: rows.length > limit,
    };
  });
}

/** Revoke a pending invitation (owner/admin). */
export async function revokeInvitation(
  db: Db,
  input: { orgId: string; invitationId: string; actorId: string; actorEmail: string },
): Promise<OrgInvitationRow> {
  const member = await requireMembership(db, input.orgId, input.actorId);
  requireRole(member, canManageMembers, "Only organization owners and admins can revoke invitations.");
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const rows = await txDb
      .select()
      .from(organizationInvitations)
      .where(
        and(
          eq(organizationInvitations.id, input.invitationId),
          eq(organizationInvitations.organizationId, input.orgId),
        ),
      );
    const inv = rows[0];
    if (!inv) throw new OrgError(404, "not_found", "Invitation not found.");
    if (inv.acceptedAt) {
      throw new OrgError(409, "conflict", "This invitation has already been accepted.");
    }
    if (inv.revokedAt) {
      throw new OrgError(409, "conflict", "This invitation has already been revoked.");
    }
    const [updated] = await txDb
      .update(organizationInvitations)
      .set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(eq(organizationInvitations.id, inv.id))
      .returning();
    if (!updated) throw new OrgError(500, "server_error", "Could not revoke the invitation.");
    await audit(txDb, {
      actor: input.actorEmail,
      action: "organization.invitation_revoked",
      organizationId: input.orgId,
      summary: { invitationId: inv.id },
    });
    return updated;
  });
}

/**
 * Accept an invitation by bearer token (single-use). Unknown or revoked
 * tokens are 404; expired tokens 422; an already-accepted token 409.
 * Possession of the token is the credential (it is shown once to the
 * inviter for delivery to the invitee); no email match is enforced.
 */
export async function acceptInvitation(
  db: Db,
  input: { token: string; userId: string; actorEmail: string },
): Promise<{ organization: OrgRow; role: OrgRole; member: OrgMemberRow }> {
  const tokenHash = createHash("sha256").update(input.token).digest("hex");
  const found = await db
    .select()
    .from(organizationInvitations)
    .where(eq(organizationInvitations.tokenHash, tokenHash));
  const inv = found[0];
  if (!inv || inv.revokedAt) throw new OrgError(404, "not_found", "Invitation not found or revoked.");
  if (inv.acceptedAt) throw new OrgError(409, "conflict", "This invitation has already been accepted.");
  if (inv.expiresAt.getTime() < Date.now()) {
    throw new OrgError(422, "invitation_expired", "This invitation has expired. Ask the organization owner to invite you again.");
  }
  try {
    return await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await setOrgGuc(tx, inv.organizationId);
      const orgRows = await txDb
        .select()
        .from(organizations)
        .where(eq(organizations.id, inv.organizationId));
      const org = orgRows[0];
      if (!org) throw new OrgError(404, "not_found", "Invitation not found or revoked.");
      if (org.status === "closed") {
        throw new OrgError(409, "conflict", "This organization is closed and cannot accept new members.");
      }
      const [member] = await txDb
        .insert(organizationMembers)
        .values({ organizationId: org.id, userId: input.userId, role: inv.role })
        .returning();
      if (!member) throw new OrgError(500, "server_error", "Could not accept the invitation.");
      const [updated] = await txDb
        .update(organizationInvitations)
        .set({ acceptedAt: new Date(), updatedAt: new Date() })
        .where(eq(organizationInvitations.id, inv.id))
        .returning();
      if (!updated) throw new OrgError(500, "server_error", "Could not accept the invitation.");
      await audit(txDb, {
        actor: input.actorEmail,
        action: "organization.invitation_accepted",
        organizationId: org.id,
        summary: { userId: input.userId, role: inv.role },
      });
      return { organization: org, role: inv.role, member };
    });
  } catch (err) {
    if (err instanceof OrgError) throw err;
    if (isUniqueViolation(err)) {
      throw new OrgError(409, "conflict", "You are already a member of this organization.");
    }
    throw err;
  }
}

/** Change a member's role (owner/admin; only owners manage owner/admin). Last owner guarded. */
export async function changeMemberRole(
  db: Db,
  input: { orgId: string; actorId: string; actorEmail: string; targetUserId: string; role: OrgRole },
): Promise<OrgMemberRow> {
  const member = await requireMembership(db, input.orgId, input.actorId);
  requireRole(member, canManageMembers, "Only organization owners and admins can change member roles.");
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const rows = await txDb
      .select()
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, input.orgId),
          eq(organizationMembers.userId, input.targetUserId),
          isNull(organizationMembers.disabledAt),
        ),
      );
    const target = rows[0];
    if (!target) throw new OrgError(404, "not_found", "Member not found.");
    if (!canManageMember(member.role, target.role, input.role)) {
      throw new OrgError(403, "forbidden", "Only the organization owner can manage owner and admin members or roles.");
    }
    if (target.role === "owner" && input.role !== "owner" && (await ownerCount(txDb, input.orgId)) <= 1) {
      throw new OrgError(409, "last_owner", "The last owner cannot be demoted. Promote another owner first.");
    }
    const [updated] = await txDb
      .update(organizationMembers)
      .set({ role: input.role, updatedAt: new Date() })
      .where(eq(organizationMembers.id, target.id))
      .returning();
    if (!updated) throw new OrgError(500, "server_error", "Could not change the member role.");
    await audit(txDb, {
      actor: input.actorEmail,
      action: "organization.member_role_changed",
      organizationId: input.orgId,
      summary: { userId: input.targetUserId, role: input.role },
    });
    return updated;
  });
}

/** Remove a member (owner/admin; only owners manage owner/admin). Last owner guarded. */
export async function removeMember(
  db: Db,
  input: { orgId: string; actorId: string; actorEmail: string; targetUserId: string },
): Promise<{ removed: true; userId: string }> {
  const member = await requireMembership(db, input.orgId, input.actorId);
  requireRole(member, canManageMembers, "Only organization owners and admins can remove members.");
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const rows = await txDb
      .select()
      .from(organizationMembers)
      .where(
        and(
          eq(organizationMembers.organizationId, input.orgId),
          eq(organizationMembers.userId, input.targetUserId),
          isNull(organizationMembers.disabledAt),
        ),
      );
    const target = rows[0];
    if (!target) throw new OrgError(404, "not_found", "Member not found.");
    if (!canManageMember(member.role, target.role)) {
      throw new OrgError(403, "forbidden", "Only the organization owner can remove owner and admin members.");
    }
    if (target.role === "owner" && (await ownerCount(txDb, input.orgId)) <= 1) {
      throw new OrgError(409, "last_owner", "The last owner cannot be removed. Promote another owner first.");
    }
    await txDb.delete(organizationMembers).where(eq(organizationMembers.id, target.id));
    await audit(txDb, {
      actor: input.actorEmail,
      action: "organization.member_removed",
      organizationId: input.orgId,
      summary: { userId: input.targetUserId, role: target.role },
    });
  });
  return { removed: true, userId: input.targetUserId };
}

/**
 * Start (or restart) domain verification: stores a pending row with a
 * fresh challenge token. DNS checking itself is the separate domain
 * verification module (another agent); markDomainVerified below is the
 * internal transition it will call. Re-adding a pending/failed domain
 * regenerates the token (resend); a verified domain conflicts.
 */
export async function addDomain(
  db: Db,
  input: { orgId: string; actorId: string; actorEmail: string; domain: string },
): Promise<OrgDomainRow> {
  const member = await requireMembership(db, input.orgId, input.actorId);
  requireRole(member, canManageMembers, "Only organization owners and admins can add domains.");
  const domain = normalizeDomain(input.domain);
  const verificationToken = randomBytes(24).toString("hex");
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const existing = await txDb
      .select()
      .from(organizationDomains)
      .where(
        and(
          eq(organizationDomains.organizationId, input.orgId),
          eq(organizationDomains.domain, domain),
        ),
      );
    const row0 = existing[0];
    if (row0?.status === "verified") {
      throw new OrgError(409, "conflict", "This domain is already verified for the organization.");
    }
    let row: OrgDomainRow | undefined;
    if (row0) {
      [row] = await txDb
        .update(organizationDomains)
        .set({ status: "pending", verificationToken, verifiedAt: null, updatedAt: new Date() })
        .where(eq(organizationDomains.id, row0.id))
        .returning();
    } else {
      [row] = await txDb
        .insert(organizationDomains)
        .values({ organizationId: input.orgId, domain, verificationToken })
        .returning();
    }
    if (!row) throw new OrgError(500, "server_error", "Could not add the domain.");
    await audit(txDb, {
      actor: input.actorEmail,
      action: "organization.domain_added",
      organizationId: input.orgId,
      summary: { domain },
    });
    return row;
  });
}

/** List domains for an org (any member). Challenge tokens are not listed. */
export async function listDomains(
  db: Db,
  orgId: string,
  userId: string,
): Promise<OrgDomainRow[]> {
  await requireMembership(db, orgId, userId);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, orgId);
    return txDb
      .select()
      .from(organizationDomains)
      .where(eq(organizationDomains.organizationId, orgId))
      .orderBy(desc(organizationDomains.createdAt), desc(organizationDomains.id));
  });
}

/**
 * Internal status transition for the domain-verification module: mark a
 * stored domain verified (sets verified_at). Not exposed as an HTTP
 * route in D1 core; the verifying module (DNS TXT check) calls this
 * after a successful challenge check.
 */
export async function markDomainVerified(
  db: Db,
  orgId: string,
  domain: string,
): Promise<OrgDomainRow> {
  const normalized = normalizeDomain(domain);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, orgId);
    const [row] = await txDb
      .update(organizationDomains)
      .set({ status: "verified", verifiedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(organizationDomains.organizationId, orgId),
          eq(organizationDomains.domain, normalized),
        ),
      )
      .returning();
    if (!row) throw new OrgError(404, "not_found", "Domain not found.");
    return row;
  });
}

/** Internal transition pairing markDomainVerified, for the verifying module. */
export async function markDomainFailed(
  db: Db,
  orgId: string,
  domain: string,
): Promise<OrgDomainRow> {
  const normalized = normalizeDomain(domain);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, orgId);
    const [row] = await txDb
      .update(organizationDomains)
      .set({ status: "failed", verifiedAt: null, updatedAt: new Date() })
      .where(
        and(
          eq(organizationDomains.organizationId, orgId),
          eq(organizationDomains.domain, normalized),
        ),
      )
      .returning();
    if (!row) throw new OrgError(404, "not_found", "Domain not found.");
    return row;
  });
}

/**
 * Run a domain ownership check (DNS TXT first, HTTPS file second) for
 * an org domain row. Owner/admin only. On success the row is marked
 * verified and the check audit-logged; on failure the row stays
 * pending and a plain-language reason is returned (the UI shows it and
 * the publisher can retry). Network/clock operations are injected via
 * `deps` (production wiring lives in routes/devOrgs.ts; tests inject
 * fakes, so no real DNS/HTTPS happens here).
 */
export async function verifyDomain(
  db: Db,
  input: {
    orgId: string;
    actorId: string;
    actorEmail: string;
    domain: string;
    deps: DomainVerificationDeps;
  },
): Promise<{ row: OrgDomainRow; state: "verified" | "pending"; failureReason?: string }> {
  const member = await requireMembership(db, input.orgId, input.actorId);
  requireRole(member, canManageMembers, "Only organization owners and admins can verify domains.");
  const domain = normalizeDomain(input.domain);
  const rows = await db
    .select()
    .from(organizationDomains)
    .where(
      and(
        eq(organizationDomains.organizationId, input.orgId),
        eq(organizationDomains.domain, domain),
      ),
    );
  const row0 = rows[0];
  if (!row0) throw new OrgError(404, "not_found", "Domain not found.");
  if (row0.status === "verified") return { row: row0, state: "verified" };

  const record: DomainVerificationRecord = {
    id: row0.id,
    organizationId: row0.organizationId,
    domain: row0.domain,
    method: "dns_txt",
    token: row0.verificationToken,
    status: row0.status,
    createdAt: row0.createdAt,
    lastCheckedAt: row0.updatedAt,
    verifiedAt: row0.verifiedAt,
    failureReason: null,
  };
  const txtResult: DomainCheckResult = await checkDomain(record, input.deps);
  let final = txtResult;
  if (txtResult.status !== "verified") {
    const httpsResult = await checkDomain({ ...record, method: "https_file" }, input.deps);
    if (httpsResult.status === "verified") {
      final = httpsResult;
    } else if (httpsResult.failureReason && txtResult.failureReason) {
      final = {
        ...txtResult,
        failureReason: `${txtResult.failureReason} Also checked the HTTPS file method: ${httpsResult.failureReason}`,
      };
    } else {
      final = httpsResult.failureReason ? httpsResult : txtResult;
    }
  }
  if (final.status === "verified") {
    const updated = await markDomainVerified(db, input.orgId, domain);
    await audit(db, {
      actor: input.actorEmail,
      action: "organization.domain_verified",
      organizationId: input.orgId,
      summary: { domain },
    });
    return { row: updated, state: "verified" };
  }
  return { row: row0, state: "pending", failureReason: final.failureReason };
}

/** One published agreement as listed to an org, with acceptance state. */
export interface OrgAgreementItem {
  id: string;
  kind: string;
  version: string;
  status: string;
  effectiveAt: Date | null;
  accepted: boolean;
  acceptedAt: Date | null;
}

/**
 * List published agreements (latest published version per kind) with
 * this org's acceptance state. Any org member may read.
 */
export async function listAgreements(
  db: Db,
  orgId: string,
  userId: string,
): Promise<OrgAgreementItem[]> {
  await requireMembership(db, orgId, userId);
  const published = await db
    .select()
    .from(agreements)
    .where(eq(agreements.status, "published"))
    .orderBy(desc(agreements.effectiveAt), desc(agreements.createdAt));
  const latestByKind = new Map<string, (typeof published)[number]>();
  for (const a of published) {
    if (!latestByKind.has(a.kind)) latestByKind.set(a.kind, a);
  }
  const items: OrgAgreementItem[] = [];
  for (const a of latestByKind.values()) {
    const [acc] = await db
      .select()
      .from(agreementAcceptances)
      .where(
        and(
          eq(agreementAcceptances.organizationId, orgId),
          eq(agreementAcceptances.agreementId, a.id),
        ),
      );
    items.push({
      id: a.id,
      kind: a.kind,
      version: a.version,
      status: a.status,
      effectiveAt: a.effectiveAt,
      accepted: Boolean(acc),
      acceptedAt: acc ? acc.acceptedAt : null,
    });
  }
  return items;
}

/**
 * Record an agreement acceptance for an org (owner/admin). Records the
 * typed name + IP hash. Idempotent: re-accepting the same agreement
 * returns the existing acceptance instead of a second row.
 */
export async function acceptAgreement(
  db: Db,
  input: {
    orgId: string;
    actorId: string;
    actorEmail: string;
    agreementId: string;
    typedName: string;
    ipHash: string | null;
  },
): Promise<{ agreementId: string; kind: string; version: string; acceptedAt: Date; alreadyAccepted: boolean }> {
  const member = await requireMembership(db, input.orgId, input.actorId);
  requireRole(member, canManageMembers, "Only organization owners and admins can accept agreements.");
  const typedName = input.typedName.trim();
  if (!typedName || typedName.length > 120) {
    throw new OrgError(422, "validation_failed", "Type your full name to accept (1–120 characters).", [
      { path: "typedName", message: "must be 1..120 characters" },
    ]);
  }
  const [agreement] = await db
    .select()
    .from(agreements)
    .where(eq(agreements.id, input.agreementId));
  if (!agreement || agreement.status !== "published") {
    throw new OrgError(404, "not_found", "Agreement not found.");
  }
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await setOrgGuc(tx, input.orgId);
    const [existing] = await txDb
      .select()
      .from(agreementAcceptances)
      .where(
        and(
          eq(agreementAcceptances.organizationId, input.orgId),
          eq(agreementAcceptances.agreementId, agreement.id),
        ),
      );
    if (existing) {
      return {
        agreementId: agreement.id,
        kind: agreement.kind,
        version: agreement.version,
        acceptedAt: existing.acceptedAt,
        alreadyAccepted: true,
      };
    }
    const [acc] = await txDb
      .insert(agreementAcceptances)
      .values({
        organizationId: input.orgId,
        userId: input.actorId,
        agreementId: agreement.id,
        typedName,
        ipHash: input.ipHash,
      })
      .returning();
    if (!acc) throw new OrgError(500, "server_error", "Could not record the acceptance.");
    await audit(txDb, {
      actor: input.actorEmail,
      action: "organization.agreement_accepted",
      organizationId: input.orgId,
      summary: { kind: agreement.kind, version: agreement.version },
    });
    return {
      agreementId: agreement.id,
      kind: agreement.kind,
      version: agreement.version,
      acceptedAt: acc.acceptedAt,
      alreadyAccepted: false,
    };
  });
}
