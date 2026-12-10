import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { AgentDetailSchema, type AgentDetail } from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  agents,
  agentVersions,
  listingPreviewTokens,
  publishers,
} from "../db/schema.js";
import { getMembership, type OrgMemberRow } from "../orgs/service.js";
import { embedText, manifestSearchText } from "../search/embedding.js";
import { contentHashOf } from "./canonical.js";
import { EDITABLE_STATES, assertEditable } from "./lifecycle.js";
import { PackageValidationError, validatePackage } from "./validate.js";

/**
 * Developer Portal listing service (D2): organization-owned draft
 * agent listings on /dev/v1.
 *
 * Tenancy: an org's agents are the agents whose publisher row carries
 * that organization (publishers.organization_id, migration 0019).
 * Every read/write resolves membership first — non-members and
 * cross-org access both surface as 404 (no existence leak, mirroring
 * the org service); an authenticated member without a write role
 * gets 403. Writes require owner/admin/developer.
 *
 * Drafts are ordinary agent_versions rows in state "draft", so the
 * public catalog (published-only) never exposes them. Saves are
 * optimistic-concurrency checked against baseContentHash and stay
 * idempotent when the submitted manifest is unchanged.
 *
 * RLS: the migration-0019 policies are lax-by-default (app.org_id
 * unset), and this service deliberately does not set the GUC —
 * service-layer membership checks above are the boundary, as with
 * membership resolution in the org service. The policies remain
 * defence in depth for future org-scoped transactions.
 */

export interface ListingField {
  path: string;
  issue?: string;
  message: string;
}

export class ListingError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: ListingField[];
  constructor(status: number, code: string, detail: string, fields?: ListingField[]) {
    super(detail);
    this.name = "ListingError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

/** Roles allowed to create/edit listings and mint preview tokens. */
export const WRITE_ROLES: readonly string[] = ["owner", "admin", "developer"];

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ""}` : String(err);
  return msg.includes("23505") || msg.includes("unique");
}

/** Resolve an enabled membership or 404 (non-members learn nothing). */
export async function assertMember(db: Db, orgId: string, userId: string): Promise<OrgMemberRow> {
  const member = await getMembership(db, orgId, userId);
  if (!member) throw new ListingError(404, "not_found", "Organization not found.");
  return member;
}

export function assertWriteRole(member: { role: string }): void {
  if (!WRITE_ROLES.includes(member.role)) {
    throw new ListingError(
      403,
      "forbidden",
      "You need an owner, admin, or developer role to change listings.",
    );
  }
}

async function requireWriteMember(db: Db, orgId: string, userId: string): Promise<OrgMemberRow> {
  const member = await assertMember(db, orgId, userId);
  assertWriteRole(member);
  return member;
}

export type PublisherRow = typeof publishers.$inferSelect;
export type OrgRef = { id: string; slug: string; name: string };

/**
 * The publisher profile owned by an organization: returns the org's
 * existing publisher, or creates one (slug = publisherSlug ?? org
 * slug, name = org name, unverified). A slug owned by another org —
 * or by a legacy unowned publisher — is never claimed: 409.
 */
export async function resolveOrgPublisher(
  db: Db,
  org: OrgRef,
  publisherSlug?: string,
): Promise<PublisherRow> {
  const slug = publisherSlug ?? org.slug;
  const rows = await db.select().from(publishers).where(eq(publishers.slug, slug));
  const existing = rows[0];
  if (existing) {
    if (existing.organizationId === org.id) return existing;
    throw new ListingError(
      409,
      "publisher_slug_taken",
      "That publisher name is already taken by another organization. Choose another.",
    );
  }
  try {
    const [row] = await db
      .insert(publishers)
      .values({ slug, name: org.name, verified: false, organizationId: org.id })
      .returning();
    if (!row) throw new ListingError(500, "server_error", "Could not create the publisher profile.");
    return row;
  } catch (err) {
    if (err instanceof ListingError) throw err;
    if (isUniqueViolation(err)) {
      throw new ListingError(
        409,
        "publisher_slug_taken",
        "That publisher name is already taken by another organization. Choose another.",
      );
    }
    throw err;
  }
}

export interface DraftTemplateInput {
  slug: string;
  name: string;
  tagline?: string;
  description?: string;
  category?: string;
  version?: string;
  publisher: { id: string; slug: string; name: string; verified: boolean };
}

/** Placeholder id until the agent row exists; the stored manifest is
 *  returned as-is by reads so content hashes stay stable across saves. */
const DRAFT_MANIFEST_ID = "00000000-0000-4000-8000-000000000000";

/** A complete AgentDetail that passes validatePackage, for a new draft. */
export function draftManifestTemplate(input: DraftTemplateInput): AgentDetail {
  const version = input.version ?? "0.1.0";
  return {
    id: DRAFT_MANIFEST_ID,
    slug: input.slug,
    name: input.name,
    tagline: input.tagline ?? "",
    avatarSeed: input.slug,
    publisher: input.publisher,
    categories: [input.category ?? "productivity"],
    pricing: { model: "free", displayText: "Free" },
    rating: null,
    ratingCount: 0,
    successRate: null,
    successSample: 0,
    capabilityTier: "balanced",
    autonomyLevel: 2,
    avgTaskSeconds: null,
    costPerTaskMinor: null,
    languages: ["en"],
    contentRating: "everyone",
    regions: ["worldwide"],
    updatedAt: new Date().toISOString(),
    version,
    description: input.description ?? input.tagline ?? `${input.name} — draft listing.`,
    canDo: [],
    limitations: [],
    toolsUsed: [],
    permissions: [],
    dataHandling: { retention: "30d", thirdPartySharing: false, usedForTraining: false },
    defaultApprovalMode: "ask_risky",
    runsCompleted: 0,
    chartPosition: null,
    versions: [{ version, publishedAt: "", changelog: "Initial draft", current: true }],
    evalSuites: [],
    runtimeKind: "declarative",
    supportUrl: "https://agentstore.dev/support",
    privacyUrl: "https://agentstore.dev/privacy",
    termsUrl: "https://agentstore.dev/terms",
    statusUrl: "https://agentstore.dev/status",
    sourceUrl: null,
    trialRunsLeft: null,
  };
}

/** Agent + publisher, or 404 when missing or owned by another org. */
async function findOrgAgent(
  db: Db,
  orgId: string,
  slug: string,
): Promise<{ agent: typeof agents.$inferSelect; publisher: PublisherRow }> {
  const rows = await db.select().from(agents).where(eq(agents.slug, slug));
  const agent = rows[0];
  if (!agent || !agent.publisherId) {
    throw new ListingError(404, "not_found", "Agent not found.");
  }
  const pubRows = await db.select().from(publishers).where(eq(publishers.id, agent.publisherId));
  const publisher = pubRows[0];
  if (!publisher || publisher.organizationId !== orgId) {
    throw new ListingError(404, "not_found", "Agent not found.");
  }
  return { agent, publisher };
}

export interface CreateDraftAgentInput {
  org: OrgRef;
  actorId: string;
  slug: string;
  name: string;
  tagline?: string;
  description?: string;
  category?: string;
  version?: string;
  publisherSlug?: string;
}

export interface CreatedDraft {
  slug: string;
  version: string;
  state: string;
  contentHash: string;
  manifest: AgentDetail;
}

/** Create a draft agent (state "draft") under the org's publisher. */
export async function createDraftAgent(db: Db, input: CreateDraftAgentInput): Promise<CreatedDraft> {
  await requireWriteMember(db, input.org.id, input.actorId);

  const taken = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, input.slug));
  if (taken.length > 0) {
    throw new ListingError(409, "slug_taken", "That agent slug is already taken. Choose another.");
  }

  const publisher = await resolveOrgPublisher(db, input.org, input.publisherSlug);
  const manifest = validatePackage(
    draftManifestTemplate({
      slug: input.slug,
      name: input.name,
      tagline: input.tagline,
      description: input.description,
      category: input.category,
      version: input.version,
      publisher: {
        id: publisher.id,
        slug: publisher.slug,
        name: publisher.name,
        verified: publisher.verified,
      },
    }),
  );
  const hash = contentHashOf(manifest);

  try {
    await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const [agent] = await txDb
        .insert(agents)
        .values({ slug: input.slug, publisherId: publisher.id, suspended: false })
        .returning({ id: agents.id });
      if (!agent) throw new ListingError(500, "server_error", "Could not create the agent.");
      await txDb.insert(agentVersions).values({
        agentId: agent.id,
        version: manifest.version,
        manifest,
        changelog: "Initial draft",
        state: "draft",
        contentHash: hash,
        embedding: embedText(manifestSearchText(manifest)),
      });
      await recordAudit(txDb, {
        actor: input.actorId,
        action: "dev_agent.created",
        target: "agent_version",
        inputSummary: {
          slug: input.slug,
          version: manifest.version,
          organizationId: input.org.id,
          contentHash: hash.slice(0, 12),
        },
        result: "ok",
      });
    });
  } catch (err) {
    if (err instanceof ListingError) throw err;
    if (isUniqueViolation(err)) {
      throw new ListingError(409, "slug_taken", "That agent slug is already taken. Choose another.");
    }
    throw err;
  }

  return { slug: input.slug, version: manifest.version, state: "draft", contentHash: hash, manifest };
}

export interface OrgAgentListItem {
  slug: string;
  name: string;
  tagline: string;
  state: string;
  version: string;
  contentHash: string;
  updatedAt: string;
}

/** The org's agents (latest version per agent), newest first, max 100. */
export async function listOrgAgents(db: Db, orgId: string, actorId: string): Promise<OrgAgentListItem[]> {
  await assertMember(db, orgId, actorId);
  const rows = await db
    .select({ agent: agents })
    .from(agents)
    .innerJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(eq(publishers.organizationId, orgId))
    .orderBy(desc(agents.updatedAt))
    .limit(100);

  const items: OrgAgentListItem[] = [];
  for (const { agent } of rows) {
    const versionRows = await db
      .select()
      .from(agentVersions)
      .where(eq(agentVersions.agentId, agent.id))
      .orderBy(desc(agentVersions.updatedAt), desc(agentVersions.createdAt))
      .limit(1);
    const latest = versionRows[0];
    const parsed = latest ? AgentDetailSchema.safeParse(latest.manifest) : null;
    items.push({
      slug: agent.slug,
      name: parsed?.success ? parsed.data.name : agent.slug,
      tagline: parsed?.success ? parsed.data.tagline : "",
      state: latest?.state ?? "draft",
      version: latest?.version ?? "",
      contentHash: latest?.contentHash ?? "",
      updatedAt: (latest?.updatedAt ?? agent.updatedAt).toISOString(),
    });
  }
  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return items;
}

export interface OrgAgentDetail {
  slug: string;
  version: string;
  state: string;
  contentHash: string;
  manifest: AgentDetail;
  versions: Array<{ version: string; state: string; contentHash: string; updatedAt: string }>;
}

/**
 * One org agent: the manifest of its latest editable version (draft /
 * changes_requested), else its latest version overall, plus the full
 * version list. The manifest is returned exactly as stored (parsed),
 * so a client can PUT it back unchanged and hit the unchanged path.
 */
export async function getOrgAgent(
  db: Db,
  orgId: string,
  slug: string,
  actorId: string,
): Promise<OrgAgentDetail> {
  await assertMember(db, orgId, actorId);
  const { agent } = await findOrgAgent(db, orgId, slug);
  const versionRows = await db
    .select()
    .from(agentVersions)
    .where(eq(agentVersions.agentId, agent.id))
    .orderBy(desc(agentVersions.updatedAt), desc(agentVersions.createdAt));
  const latest = versionRows[0];
  if (!latest) throw new ListingError(404, "not_found", "Agent not found.");
  const draft =
    versionRows.find((v) => (EDITABLE_STATES as readonly string[]).includes(v.state)) ?? latest;
  const parsed = AgentDetailSchema.safeParse(draft.manifest);
  if (!parsed.success) throw new ListingError(500, "server_error", "Stored listing is invalid.");
  return {
    slug,
    version: draft.version,
    state: draft.state,
    contentHash: draft.contentHash,
    manifest: parsed.data,
    versions: versionRows.map((v) => ({
      version: v.version,
      state: v.state,
      contentHash: v.contentHash,
      updatedAt: v.updatedAt.toISOString(),
    })),
  };
}

export interface SaveOrgDraftInput {
  orgId: string;
  actorId: string;
  slug: string;
  version: string;
  manifest: unknown;
  baseContentHash: string;
}

export interface SaveOrgDraftResult {
  slug: string;
  version: string;
  contentHash: string;
  unchanged: boolean;
}

/**
 * Save an editable draft version with optimistic concurrency:
 * baseContentHash must equal the stored hash (409 draft_conflict
 * otherwise), except that resubmitting an identical manifest is an
 * idempotent no-op (unchanged: true) regardless of the base.
 */
export async function saveOrgDraft(db: Db, input: SaveOrgDraftInput): Promise<SaveOrgDraftResult> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const { agent } = await findOrgAgent(db, input.orgId, input.slug);
  const rows = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, input.version)));
  const row = rows[0];
  if (!row) throw new ListingError(404, "not_found", "Version not found.");

  let manifest: AgentDetail;
  try {
    manifest = validatePackage(input.manifest);
  } catch (err) {
    if (err instanceof PackageValidationError) {
      throw new ListingError(
        422,
        "validation_failed",
        "The listing did not pass validation. Fix the fields below and try again.",
        err.issues.map((i) => ({ path: i.path, issue: i.code, message: i.message })),
      );
    }
    throw err;
  }

  if (manifest.slug !== input.slug || manifest.version !== input.version) {
    throw new ListingError(422, "manifest_mismatch", "Manifest slug/version do not match the version being saved.", [
      {
        path: manifest.slug !== input.slug ? "slug" : "version",
        issue: "manifest_mismatch",
        message: "Manifest slug and version must match the URL.",
      },
    ]);
  }

  // Security hardening (D2-D5 review): server-owned trust fields are
  // normalised before hashing/storage so drafts never carry inflated
  // rating/success/publisher claims (mirrors submit-time normalization).
  const pubRows = agent.publisherId
    ? await db.select().from(publishers).where(eq(publishers.id, agent.publisherId))
    : [];
  const pub = pubRows[0];
  if (pub) {
    manifest = {
      ...manifest,
      publisher: { id: pub.id, slug: pub.slug, name: pub.name, verified: false },
      rating: null,
      ratingCount: 0,
      successRate: null,
      successSample: 0,
      runsCompleted: 0,
      evalSuites: [],
    };
  }

  try {
    assertEditable(row.state);
  } catch {
    throw new ListingError(
      409,
      "version_immutable",
      `Version in state ${row.state} cannot be modified. Published versions are immutable.`,
    );
  }

  const hash = contentHashOf(manifest);
  if (hash === row.contentHash) {
    return { slug: input.slug, version: input.version, contentHash: hash, unchanged: true };
  }
  if (input.baseContentHash !== row.contentHash) {
    throw new ListingError(
      409,
      "draft_conflict",
      "This draft changed since you loaded it. Reload and try again.",
    );
  }

  const currentEntry = manifest.versions.find((v) => v.current);
  const updated = await db
    .update(agentVersions)
    .set({
      manifest,
      changelog: currentEntry?.changelog ?? row.changelog,
      contentHash: hash,
      embedding: embedText(manifestSearchText(manifest)),
    })
    .where(and(eq(agentVersions.id, row.id), eq(agentVersions.contentHash, input.baseContentHash)))
    .returning({ id: agentVersions.id });
  if (!updated[0]) {
    throw new ListingError(
      409,
      "draft_conflict",
      "This draft changed since you loaded it. Reload and try again.",
    );
  }

  await recordAudit(db, {
    actor: input.actorId,
    action: "dev_agent.draft_saved",
    target: "agent_version",
    inputSummary: {
      slug: input.slug,
      version: input.version,
      organizationId: input.orgId,
      contentHash: hash.slice(0, 12),
    },
    result: "ok",
  });
  return { slug: input.slug, version: input.version, contentHash: hash, unchanged: false };
}

export interface CreatePreviewTokenInput {
  orgId: string;
  actorId: string;
  slug: string;
  version?: string;
  ttlMinutes?: number;
}

export interface CreatedPreviewToken {
  id: string;
  token: string;
  expiresAt: Date;
}

/** Mint a preview link (default latest version, TTL 1–15 minutes). */
export async function createPreviewToken(
  db: Db,
  input: CreatePreviewTokenInput,
): Promise<CreatedPreviewToken> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const { agent } = await findOrgAgent(db, input.orgId, input.slug);

  const ttl = input.ttlMinutes ?? 15;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 15) {
    throw new ListingError(422, "validation_failed", "Preview links last at most 15 minutes.", [
      { path: "ttlMinutes", issue: "ttl_out_of_range", message: "must be between 1 and 15 minutes" },
    ]);
  }

  const versionRow = input.version
    ? (
        await db
          .select()
          .from(agentVersions)
          .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, input.version)))
      )[0]
    : (
        await db
          .select()
          .from(agentVersions)
          .where(eq(agentVersions.agentId, agent.id))
          .orderBy(desc(agentVersions.updatedAt), desc(agentVersions.createdAt))
          .limit(1)
      )[0];
  if (!versionRow) throw new ListingError(404, "not_found", "Version not found.");

  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const expiresAt = new Date(Date.now() + ttl * 60_000);
  const [row] = await db
    .insert(listingPreviewTokens)
    .values({
      organizationId: input.orgId,
      agentId: agent.id,
      version: versionRow.version,
      tokenHash,
      expiresAt,
      createdBy: input.actorId,
    })
    .returning({ id: listingPreviewTokens.id });
  if (!row) throw new ListingError(500, "server_error", "Could not create the preview link.");

  await recordAudit(db, {
    actor: input.actorId,
    action: "dev_agent.preview_created",
    target: "agent_version",
    inputSummary: {
      slug: input.slug,
      version: versionRow.version,
      organizationId: input.orgId,
      expiresAt: expiresAt.toISOString(),
    },
    result: "ok",
  });
  return { id: row.id, token, expiresAt };
}

/** Revoke a preview link owned by the org (404 when not the org's). */
export async function revokePreviewToken(
  db: Db,
  input: { orgId: string; actorId: string; id: string },
): Promise<{ revoked: true }> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const rows = await db
    .select()
    .from(listingPreviewTokens)
    .where(
      and(
        eq(listingPreviewTokens.id, input.id),
        eq(listingPreviewTokens.organizationId, input.orgId),
      ),
    );
  const tok = rows[0];
  if (!tok) throw new ListingError(404, "not_found", "Preview link not found.");
  if (!tok.revokedAt) {
    await db
      .update(listingPreviewTokens)
      .set({ revokedAt: new Date() })
      .where(eq(listingPreviewTokens.id, tok.id));
  }
  await recordAudit(db, {
    actor: input.actorId,
    action: "dev_agent.preview_revoked",
    target: "agent_version",
    inputSummary: { organizationId: input.orgId, previewTokenId: tok.id },
    result: "ok",
  });
  return { revoked: true };
}

export interface ResolvedPreview {
  state: string;
  manifest: AgentDetail;
  version: string;
}

/**
 * Resolve a preview bearer token (public, no auth): returns the
 * stored manifest with the publisher replaced by the real publisher
 * row, or null for unknown/expired/revoked tokens and any broken
 * org/publisher link (fail closed).
 */
export async function resolvePreviewToken(db: Db, token: string): Promise<ResolvedPreview | null> {
  if (!token) return null;
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const rows = await db
    .select()
    .from(listingPreviewTokens)
    .where(eq(listingPreviewTokens.tokenHash, tokenHash));
  const tok = rows[0];
  if (!tok || tok.revokedAt || tok.expiresAt.getTime() < Date.now()) return null;

  const agentRows = await db.select().from(agents).where(eq(agents.id, tok.agentId));
  const agent = agentRows[0];
  if (!agent || !agent.publisherId) return null;
  const pubRows = await db
    .select()
    .from(publishers)
    .where(eq(publishers.id, agent.publisherId));
  const publisher = pubRows[0];
  if (!publisher || publisher.organizationId !== tok.organizationId) return null;

  const versionRows = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, tok.version)));
  const versionRow = versionRows[0];
  if (!versionRow) return null;
  const parsed = AgentDetailSchema.safeParse(versionRow.manifest);
  if (!parsed.success) return null;

  return {
    state: versionRow.state,
    version: versionRow.version,
    manifest: {
      ...parsed.data,
      publisher: {
        id: publisher.id,
        slug: publisher.slug,
        name: publisher.name,
        verified: publisher.verified,
      },
    },
  };
}

export interface CreateNewVersionInput {
  orgId: string;
  actorId: string;
  slug: string;
  newVersion: string;
}

export interface CreatedNewVersion {
  id: string;
  slug: string;
  version: string;
  state: string;
  contentHash: string;
  manifest: AgentDetail;
}

/**
 * Create the next draft version of an org agent (D6): clone the latest
 * version's manifest, set version=newVersion, rebuild the manifest
 * versions array from the stored version rows (new current first,
 * priors with current:false and their stored publishedAt/changelog),
 * validate, and insert as "draft". 409 when the version already exists.
 * This is the changes_requested loop's write path: a revision is always
 * a NEW version (never an in-place reset of reviewed content).
 */
export async function createNewVersion(
  db: Db,
  input: CreateNewVersionInput,
): Promise<CreatedNewVersion> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const { agent } = await findOrgAgent(db, input.orgId, input.slug);

  const existing = await db
    .select({ id: agentVersions.id })
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, input.newVersion)));
  if (existing[0]) {
    throw new ListingError(409, "version_exists", `Version ${input.newVersion} already exists for this agent.`);
  }

  const rows = await db
    .select()
    .from(agentVersions)
    .where(eq(agentVersions.agentId, agent.id))
    .orderBy(desc(agentVersions.updatedAt), desc(agentVersions.createdAt));
  const latest = rows[0];
  if (!latest) throw new ListingError(404, "not_found", "Agent not found.");
  const parsedLatest = AgentDetailSchema.safeParse(latest.manifest);
  if (!parsedLatest.success) throw new ListingError(500, "server_error", "Stored listing is invalid.");

  const priorEntries = rows
    .filter((r) => r.version !== input.newVersion)
    .map((r) => ({
      version: r.version,
      publishedAt: r.publishedAt ? r.publishedAt.toISOString() : "",
      changelog: r.changelog ?? "",
      current: false,
    }));

  let manifest: AgentDetail;
  try {
    manifest = validatePackage({
      ...parsedLatest.data,
      version: input.newVersion,
      versions: [
        { version: input.newVersion, publishedAt: "", changelog: "", current: true },
        ...priorEntries,
      ],
    });
  } catch (err) {
    if (err instanceof PackageValidationError) {
      throw new ListingError(
        422,
        "validation_failed",
        "The new version did not pass validation. Fix the fields below and try again.",
        err.issues.map((i) => ({ path: i.path, issue: i.code, message: i.message })),
      );
    }
    throw err;
  }

  const hash = contentHashOf(manifest);
  let insertedId: string;
  try {
    const [inserted] = await db
      .insert(agentVersions)
      .values({
        agentId: agent.id,
        version: manifest.version,
        manifest,
        changelog: "",
        state: "draft",
        contentHash: hash,
        embedding: embedText(manifestSearchText(manifest)),
      })
      .returning({ id: agentVersions.id });
    if (!inserted) throw new ListingError(500, "server_error", "Could not create the new version.");
    insertedId = inserted.id;
  } catch (err) {
    if (err instanceof ListingError) throw err;
    if (isUniqueViolation(err)) {
      throw new ListingError(409, "version_exists", `Version ${input.newVersion} already exists for this agent.`);
    }
    throw err;
  }

  await recordAudit(db, {
    actor: input.actorId,
    action: "dev_agent.version_created",
    target: "agent_version",
    inputSummary: {
      slug: input.slug,
      version: manifest.version,
      organizationId: input.orgId,
      contentHash: hash.slice(0, 12),
    },
    result: "ok",
  });
  return {
    id: insertedId,
    slug: input.slug,
    version: manifest.version,
    state: "draft",
    contentHash: hash,
    manifest,
  };
}
