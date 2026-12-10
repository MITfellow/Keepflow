import { createHash, createPublicKey } from "node:crypto";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import type { AgentDetail } from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  agentFiles,
  agents,
  agentVersions,
  organizations,
  orgSigningKeys,
  outboxEvents,
  publishers,
} from "../db/schema.js";
import { embedText, manifestSearchText } from "../search/embedding.js";
import { ArchiveError, parseAgentArchive, type ParsedArchive } from "./archive.js";
import { contentHashOf } from "./canonical.js";
import {
  ListingError,
  assertMember,
  assertWriteRole,
  resolveOrgPublisher,
  type OrgRef,
} from "./devListings.js";
import { LifecycleError, assertTransition } from "./lifecycle.js";
import { emitOutbox } from "./outbox.js";
import { verifyManifest, type SignatureEnvelope } from "./signing.js";
import { PackageValidationError, validatePackage } from "./validate.js";

/**
 * Developer Portal releases (D3): submit a signed manifest (directly
 * or as agent.json inside a ZIP) to the org's publisher and move the
 * version to "submitted". Pipeline: validate (archive scan or package
 * validation) → publisher match → Ed25519 signature against an
 * org-trusted key → content-hash idempotency → state change + text
 * files + outbox events in ONE transaction. Resubmitting identical
 * content for a version that already left draft is an idempotent
 * no-op (200 unchanged, no new events); different content for the
 * same version string is a 409 — versions are immutable, bump it.
 *
 * A draft (or changes_requested) row with the same version+hash is
 * transitioned to submitted in place and reused; a brand-new version
 * is inserted already-submitted. Audit uses recordAudit with the
 * transaction handle (the cast pattern devListings uses), so the
 * audit row commits or rolls back with the release.
 */

export interface ReleaseField {
  path: string;
  issue?: string;
  message: string;
}

export class ReleaseError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: ReleaseField[];
  constructor(status: number, code: string, detail: string, fields?: ReleaseField[]) {
    super(detail);
    this.name = "ReleaseError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

function toReleaseError(err: unknown): ReleaseError | null {
  if (err instanceof ReleaseError) return err;
  if (err instanceof ListingError) {
    return new ReleaseError(err.status, err.code, err.message, err.fields);
  }
  return null;
}

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ""}` : String(err);
  return msg.includes("23505") || msg.includes("unique");
}

function validationFields(err: PackageValidationError): ReleaseField[] {
  return err.issues.map((i) => ({ path: i.path, issue: i.code, message: i.message }));
}

/* --------------------------- submit --------------------------- */

export interface SubmitReleaseInput {
  orgId: string;
  actorId: string;
  source: { bytes: Uint8Array } | { manifestRaw: unknown };
  envelope?: SignatureEnvelope | null;
}

export interface SubmitReleaseResult {
  status: "stored" | "unchanged";
  id: string;
  releaseId: string;
  slug: string;
  version: string;
  state: string;
  contentHash: string;
  archiveHash: string | null;
  entryCount: number | null;
  filesStored: number;
}

export async function submitRelease(
  db: Db,
  input: SubmitReleaseInput,
): Promise<SubmitReleaseResult> {
  let orgPublisherSlug: string;
  let publisherId: string;
  let publisherRow: Awaited<ReturnType<typeof resolveOrgPublisher>>;
  try {
    const member = await assertMember(db, input.orgId, input.actorId);
    assertWriteRole(member);
    const orgRows = await db
      .select({ id: organizations.id, slug: organizations.slug, name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, input.orgId));
    const org = orgRows[0];
    if (!org) throw new ReleaseError(404, "not_found", "Organization not found.");
    const orgRef: OrgRef = org;
    const publisher = await resolveOrgPublisher(db, orgRef);
    publisherRow = publisher;
    publisherId = publisher.id;
    orgPublisherSlug = publisher.slug;
  } catch (err) {
    const mapped = toReleaseError(err);
    if (mapped) throw mapped;
    throw err;
  }

  // --- Validate (archive scan preserves its error codes) ---
  const src = input.source as { bytes?: Uint8Array; manifestRaw?: unknown };
  let manifest: AgentDetail;
  let parsed: ParsedArchive | null = null;
  if (src.bytes !== undefined && src.bytes !== null) {
    try {
      parsed = parseAgentArchive(src.bytes);
    } catch (err) {
      if (err instanceof ArchiveError) {
        throw new ReleaseError(422, err.code, err.message, [
          { path: "archive", issue: err.code, message: err.message },
        ]);
      }
      if (err instanceof PackageValidationError) {
        throw new ReleaseError(
          422,
          "validation_failed",
          "The listing did not pass validation. Fix the fields below and try again.",
          validationFields(err),
        );
      }
      throw err;
    }
    manifest = parsed.manifest;
  } else if (src.manifestRaw !== undefined) {
    try {
      manifest = validatePackage(src.manifestRaw);
    } catch (err) {
      if (err instanceof PackageValidationError) {
        throw new ReleaseError(
          422,
          "validation_failed",
          "The listing did not pass validation. Fix the fields below and try again.",
          validationFields(err),
        );
      }
      throw err;
    }
  } else {
    throw new ReleaseError(422, "validation_failed", "A manifest or archive is required.", [
      { path: "source", issue: "source_missing", message: "provide a manifest or an archive" },
    ]);
  }

  if (manifest.publisher.slug !== orgPublisherSlug) {
    throw new ReleaseError(
      422,
      "publisher_mismatch",
      "The manifest publisher does not match this organization's publisher profile.",
      [
        {
          path: "publisher.slug",
          issue: "publisher_mismatch",
          message: "manifest publisher must be this organization's publisher",
        },
      ],
    );
  }

  // --- Signature: required, org-trusted (unrevoked) key, valid Ed25519 ---
  const envelope = input.envelope ?? null;
  if (!envelope || !envelope.keyId || !envelope.sig) {
    throw new ReleaseError(422, "signature_missing", "A signature envelope is required to submit a release.", [
      { path: "envelope", issue: "signature_missing", message: "a signature envelope is required" },
    ]);
  }
  const keyRows = await db
    .select()
    .from(orgSigningKeys)
    .where(
      and(
        eq(orgSigningKeys.organizationId, input.orgId),
        eq(orgSigningKeys.keyId, envelope.keyId),
        isNull(orgSigningKeys.revokedAt),
      ),
    );
  const signingKey = keyRows[0];
  if (!signingKey) {
    throw new ReleaseError(422, "key_untrusted", "This signing key is not trusted for this organization.", [
      { path: "envelope.keyId", issue: "key_untrusted", message: "key is not registered (or is revoked) for this organization" },
    ]);
  }
  if (!verifyManifest(manifest, envelope, signingKey.publicKeyPem)) {
    throw new ReleaseError(422, "signature_invalid", "The package signature does not match the manifest.", [
      { path: "envelope.sig", issue: "signature_invalid", message: "signature does not verify over the manifest" },
    ]);
  }

  // H-2 manifest trust normalization: the signature above was verified
  // on the RAW manifest. The stored form is normalized so a publisher
  // can never self-assert trust claims (publisher identity/verified,
  // ratings, success stats, eval scores, run counts) into storage.
  // Per-file SHAs are not stored (no column today; archiveHash in the
  // audit/outbox below binds the exact submitted bytes — the column
  // addition is deferred coordinator wiring).
  const rawHash = contentHashOf(manifest);
  const normalized: AgentDetail = {
    ...manifest,
    publisher: {
      id: publisherRow.id,
      slug: publisherRow.slug,
      name: publisherRow.name,
      verified: false,
    },
    rating: null,
    ratingCount: 0,
    successRate: null,
    successSample: 0,
    runsCompleted: 0,
    evalSuites: [],
  };
  const hash = contentHashOf(normalized);
  const embedding = embedText(manifestSearchText(normalized));
  const textFiles = parsed?.textFiles ?? new Map<string, string>();
  const archiveHash = parsed?.archiveHash ?? null;
  const entryCount = parsed?.entryCount ?? null;

  type TxOutcome =
    | { kind: "unchanged"; releaseId: string; state: string; contentHash: string }
    | { kind: "stored"; releaseId: string; filesStored: number };

  let outcome: TxOutcome;
  try {
    outcome = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;

      const agentRows = await txDb.select().from(agents).where(eq(agents.slug, manifest.slug));
      let agentId = agentRows[0]?.id;
      const existingAgent = agentRows[0];
      if (existingAgent) {
        if (existingAgent.publisherId !== publisherId) {
          throw new ReleaseError(
            409,
            "agent_publisher_conflict",
            "That agent slug already belongs to a different publisher.",
          );
        }
      } else {
        const [agent] = await txDb
          .insert(agents)
          .values({ slug: manifest.slug, publisherId, suspended: false })
          .returning({ id: agents.id });
        if (!agent) throw new ReleaseError(500, "server_error", "Could not create the agent.");
        agentId = agent.id;
      }
      if (!agentId) throw new ReleaseError(500, "server_error", "Could not resolve the agent.");

      const versionRows = await txDb
        .select()
        .from(agentVersions)
        .where(and(eq(agentVersions.agentId, agentId), eq(agentVersions.version, manifest.version)));
      const existing = versionRows[0];

      const currentEntry = normalized.versions.find((v) => v.current);
      let versionId: string;
      let filesStored = 0;
      let reusedExisting = false;

      if (existing) {
        // Accept either the raw (signed) hash or the normalized stored
        // hash (D2 drafts are already zeroed, so reuse matches rawHash).
        if (existing.contentHash !== rawHash && existing.contentHash !== hash) {
          throw new ReleaseError(
            409,
            "version_conflict",
            `Version ${manifest.version} already exists with different content. Bump the version to submit a new release.`,
          );
        }
        if (existing.state !== "draft" && existing.state !== "changes_requested") {
          return {
            kind: "unchanged",
            releaseId: existing.id,
            state: existing.state,
            contentHash: existing.contentHash,
          } as TxOutcome;
        }
        try {
          assertTransition(existing.state, "submitted");
        } catch (err) {
          if (err instanceof LifecycleError) {
            throw new ReleaseError(409, "invalid_transition", err.message);
          }
          throw err;
        }
        const updated = await txDb
          .update(agentVersions)
          .set({
            state: "submitted",
            manifest: normalized,
            changelog: currentEntry?.changelog ?? existing.changelog,
            contentHash: hash,
            archiveHash,
            embedding,
          })
          .where(and(eq(agentVersions.id, existing.id), eq(agentVersions.contentHash, existing.contentHash)))
          .returning({ id: agentVersions.id });
        if (!updated[0]) {
          throw new ReleaseError(409, "version_conflict", "This version changed while submitting. Try again.");
        }
        versionId = existing.id;
        reusedExisting = true;
      } else {
        const [inserted] = await txDb
          .insert(agentVersions)
          .values({
            agentId,
            version: manifest.version,
            manifest: normalized,
            changelog: currentEntry?.changelog ?? "",
            state: "submitted",
            contentHash: hash,
            archiveHash,
            embedding,
          })
          .returning({ id: agentVersions.id });
        if (!inserted) throw new ReleaseError(500, "server_error", "Could not store the release.");
        versionId = inserted.id;
      }

      // Text files only on a fresh transition/insert — never silently
      // replace the files of an already-stored version. On reuse
      // (draft→submitted or changes_requested resubmit) the previous
      // archive's files are deleted first so stale files from an
      // earlier archive can never survive into this submission (H-2:
      // files are bound to the current archiveHash via the audit row).
      if (reusedExisting) {
        await txDb.delete(agentFiles).where(eq(agentFiles.agentVersionId, versionId));
      }
      for (const [path, content] of textFiles) {
        await txDb
          .insert(agentFiles)
          .values({ agentVersionId: versionId, path, content })
          .onConflictDoUpdate({
            target: [agentFiles.agentVersionId, agentFiles.path],
            set: { content },
          });
        filesStored += 1;
      }

      await emitOutbox(txDb, [
        {
          organizationId: input.orgId,
          aggregateType: "agent_version",
          aggregateId: versionId,
          eventType: "release.validated",
          payload: { slug: manifest.slug, version: manifest.version },
        },
        {
          organizationId: input.orgId,
          aggregateType: "agent_version",
          aggregateId: versionId,
          eventType: "release.scanned",
          payload: { archiveHash, entryCount },
        },
        {
          organizationId: input.orgId,
          aggregateType: "agent_version",
          aggregateId: versionId,
          eventType: "release.signed",
          payload: { keyId: envelope.keyId },
        },
        {
          organizationId: input.orgId,
          aggregateType: "agent_version",
          aggregateId: versionId,
          eventType: "release.stored",
          payload: { state: "submitted", contentHash: hash },
        },
      ]);

      // H-2: archiveHash here + release.scanned outbox payload are the
      // evidence trail binding stored files to the submitted archive
      // (review decisions read it from audit/outbox; no column today).
      await recordAudit(txDb, {
        actor: input.actorId,
        action: "release.submitted",
        target: "agent_version",
        inputSummary: {
          slug: manifest.slug,
          version: manifest.version,
          organizationId: input.orgId,
          contentHash: hash.slice(0, 12),
          archiveHash: archiveHash ?? null,
          keyId: envelope.keyId,
        },
        result: "ok",
      });

      return { kind: "stored", releaseId: versionId, filesStored } as TxOutcome;
    });
  } catch (err) {
    const mapped = toReleaseError(err);
    if (mapped) throw mapped;
    if (isUniqueViolation(err)) {
      throw new ReleaseError(
        409,
        "version_conflict",
        `Version ${manifest.version} already exists with different content. Bump the version to submit a new release.`,
      );
    }
    throw err;
  }

  if (outcome.kind === "unchanged") {
    return {
      status: "unchanged",
      id: outcome.releaseId,
      releaseId: outcome.releaseId,
      slug: manifest.slug,
      version: manifest.version,
      state: outcome.state,
      contentHash: outcome.contentHash,
      archiveHash,
      entryCount,
      filesStored: 0,
    };
  }
  return {
    status: "stored",
    id: outcome.releaseId,
    releaseId: outcome.releaseId,
    slug: manifest.slug,
    version: manifest.version,
    state: "submitted",
    contentHash: hash,
    archiveHash,
    entryCount,
    filesStored: outcome.filesStored,
  };
}

/* --------------------------- reads --------------------------- */

export interface OrgReleaseListItem {
  id: string;
  slug: string;
  version: string;
  state: string;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
}

/** The org's releases (all versions), newest first, max 100. */
export async function listOrgReleases(
  db: Db,
  orgId: string,
  actorId: string,
): Promise<OrgReleaseListItem[]> {
  try {
    await assertMember(db, orgId, actorId);
  } catch (err) {
    const mapped = toReleaseError(err);
    if (mapped) throw mapped;
    throw err;
  }
  const rows = await db
    .select({
      id: agentVersions.id,
      slug: agents.slug,
      version: agentVersions.version,
      state: agentVersions.state,
      contentHash: agentVersions.contentHash,
      createdAt: agentVersions.createdAt,
      updatedAt: agentVersions.updatedAt,
    })
    .from(agentVersions)
    .innerJoin(agents, eq(agentVersions.agentId, agents.id))
    .innerJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(eq(publishers.organizationId, orgId))
    .orderBy(desc(agentVersions.updatedAt), desc(agentVersions.createdAt))
    .limit(100);
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    version: r.version,
    state: r.state,
    contentHash: r.contentHash,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

export interface OrgReleaseEvent {
  id: string;
  eventType: string;
  payload: unknown;
  createdAt: string;
  publishedAt: string | null;
}

/** One release's outbox events, oldest first (404 when not the org's). */
export async function listReleaseEvents(
  db: Db,
  orgId: string,
  actorId: string,
  releaseId: string,
): Promise<OrgReleaseEvent[]> {
  try {
    await assertMember(db, orgId, actorId);
  } catch (err) {
    const mapped = toReleaseError(err);
    if (mapped) throw mapped;
    throw err;
  }
  const versionRows = await db
    .select({ id: agentVersions.id })
    .from(agentVersions)
    .innerJoin(agents, eq(agentVersions.agentId, agents.id))
    .innerJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(and(eq(agentVersions.id, releaseId), eq(publishers.organizationId, orgId)));
  if (!versionRows[0]) {
    throw new ReleaseError(404, "not_found", "Release not found.");
  }
  const rows = await db
    .select()
    .from(outboxEvents)
    .where(
      and(
        eq(outboxEvents.organizationId, orgId),
        eq(outboxEvents.aggregateType, "agent_version"),
        eq(outboxEvents.aggregateId, releaseId),
      ),
    )
    .orderBy(asc(outboxEvents.createdAt), asc(outboxEvents.id));
  return rows.map((r) => ({
    id: r.id,
    eventType: r.eventType,
    payload: r.payload,
    createdAt: r.createdAt.toISOString(),
    publishedAt: r.publishedAt ? r.publishedAt.toISOString() : null,
  }));
}

/* --------------------------- signing keys --------------------------- */

export interface SigningKeyView {
  id: string;
  label: string;
  keyId: string;
  fingerprint: string;
  publicKeyPem: string;
  revokedAt: string | null;
  createdAt: string;
  createdBy: string | null;
}

type SigningKeyRow = typeof orgSigningKeys.$inferSelect;

function toSigningKeyView(row: SigningKeyRow): SigningKeyView {
  return {
    id: row.id,
    label: row.label,
    keyId: row.keyId,
    fingerprint: row.keyId,
    publicKeyPem: row.publicKeyPem,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    createdBy: row.createdBy,
  };
}

async function assertOwnerOrAdmin(db: Db, orgId: string, actorId: string): Promise<void> {
  let member: Awaited<ReturnType<typeof assertMember>>;
  try {
    member = await assertMember(db, orgId, actorId);
  } catch (err) {
    const mapped = toReleaseError(err);
    if (mapped) throw mapped;
    throw err;
  }
  if (member.role !== "owner" && member.role !== "admin") {
    throw new ReleaseError(
      403,
      "forbidden",
      "You need an owner or admin role to manage signing keys.",
    );
  }
}

/**
 * Register an org-trusted Ed25519 public key. keyId is the first 16
 * hex chars of SHA-256 over the PEM exactly as submitted. The key
 * must parse as an Ed25519 public key or it is rejected (422).
 */
export async function registerSigningKey(
  db: Db,
  input: { orgId: string; actorId: string; label: string; publicKeyPem: string },
): Promise<SigningKeyView> {
  await assertOwnerOrAdmin(db, input.orgId, input.actorId);
  const label = input.label.trim();
  if (!label || label.length > 120) {
    throw new ReleaseError(422, "validation_failed", "A signing key label is required.", [
      { path: "label", issue: "label_invalid", message: "must be 1..120 characters" },
    ]);
  }
  const publicKeyPem = input.publicKeyPem;
  if (!publicKeyPem || publicKeyPem.length > 10_000) {
    throw new ReleaseError(422, "invalid_public_key", "The public key is not a valid Ed25519 PEM.", [
      { path: "publicKeyPem", issue: "invalid_public_key", message: "must be an Ed25519 public key PEM" },
    ]);
  }
  let parsed: ReturnType<typeof createPublicKey>;
  try {
    parsed = createPublicKey(publicKeyPem);
  } catch {
    throw new ReleaseError(422, "invalid_public_key", "The public key is not a valid Ed25519 PEM.", [
      { path: "publicKeyPem", issue: "invalid_public_key", message: "must be an Ed25519 public key PEM" },
    ]);
  }
  if (parsed.asymmetricKeyType !== "ed25519") {
    throw new ReleaseError(422, "invalid_public_key", "Only Ed25519 public keys can sign releases.", [
      { path: "publicKeyPem", issue: "invalid_public_key", message: "must be an Ed25519 public key PEM" },
    ]);
  }
  const keyId = createHash("sha256").update(publicKeyPem, "utf8").digest("hex").slice(0, 16);
  let row: SigningKeyRow | undefined;
  try {
    [row] = await db
      .insert(orgSigningKeys)
      .values({
        organizationId: input.orgId,
        label,
        keyId,
        publicKeyPem,
        createdBy: input.actorId,
      })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ReleaseError(409, "signing_key_exists", "This signing key is already registered for the organization.");
    }
    throw err;
  }
  if (!row) throw new ReleaseError(500, "server_error", "Could not register the signing key.");
  await recordAudit(db, {
    actor: input.actorId,
    action: "release.signing_key_registered",
    target: "organization",
    inputSummary: { organizationId: input.orgId, keyId, label },
    result: "ok",
  });
  return toSigningKeyView(row);
}

/** List an org's signing keys (any member), newest first. */
export async function listSigningKeys(
  db: Db,
  orgId: string,
  actorId: string,
): Promise<SigningKeyView[]> {
  try {
    await assertMember(db, orgId, actorId);
  } catch (err) {
    const mapped = toReleaseError(err);
    if (mapped) throw mapped;
    throw err;
  }
  const rows = await db
    .select()
    .from(orgSigningKeys)
    .where(eq(orgSigningKeys.organizationId, orgId))
    .orderBy(desc(orgSigningKeys.createdAt), desc(orgSigningKeys.id));
  return rows.map(toSigningKeyView);
}

/** Revoke a signing key (owner/admin); 404 cross-org. Idempotent. */
export async function revokeSigningKey(
  db: Db,
  input: { orgId: string; actorId: string; id: string },
): Promise<{ revoked: true }> {
  await assertOwnerOrAdmin(db, input.orgId, input.actorId);
  const rows = await db
    .select()
    .from(orgSigningKeys)
    .where(
      and(eq(orgSigningKeys.id, input.id), eq(orgSigningKeys.organizationId, input.orgId)),
    );
  const key = rows[0];
  if (!key) throw new ReleaseError(404, "not_found", "Signing key not found.");
  if (!key.revokedAt) {
    await db
      .update(orgSigningKeys)
      .set({ revokedAt: new Date() })
      .where(eq(orgSigningKeys.id, key.id));
  }
  await recordAudit(db, {
    actor: input.actorId,
    action: "release.signing_key_revoked",
    target: "organization",
    inputSummary: { organizationId: input.orgId, keyId: key.keyId, signingKeyId: key.id },
    result: "ok",
  });
  return { revoked: true };
}
