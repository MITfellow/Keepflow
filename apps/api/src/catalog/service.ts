import { and, desc, eq, inArray } from "drizzle-orm";
import {
  AgentDetailSchema,
  type AgentDetail,
  type AgentSummary,
  type Publisher,
} from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import { agents, agentVersions, publishers, agentFiles, editorialPicks, evalResults, evalRuns } from "../db/schema.js";
import { contentHashOf } from "./canonical.js";
import { embedText, manifestSearchText } from "../search/embedding.js";
import { assertEditable, assertTransition } from "./lifecycle.js";
import { verifyManifest, type SignatureEnvelope } from "./signing.js";
import { validatePackage } from "./validate.js";

/**
 * Catalog service (M2): package import with scanner + signature +
 * content-hash idempotency, version lifecycle transitions, and the
 * public catalog reads. Published versions are immutable; public reads
 * only ever expose published, non-suspended versions.
 */

/**
 * Editorial picks (D12, migration 0030): the table lives in
 * db/schema.ts (folded in D13; canonical definition formerly in
 * preview/service.ts). Only the public surfacing columns are read
 * in catalog reads (placement/label — never notes/creator).
 */

export class ImportError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ImportError";
  }
}

export interface ImportOptions {
  envelope?: SignatureEnvelope;
  trustedKeys?: Record<string, string>;
  requireSignature?: boolean;
  actor?: string;
}

export interface ImportResult {
  status: "imported" | "unchanged";
  agentSlug: string;
  version: string;
  contentHash: string;
  state: string;
  archiveHash?: string;
  entrypointPath?: string | null;
  filesStored?: number;
}

/** Import a ZIP agent package (spec §1): parse+scan, then the normal
 *  manifest pipeline; stores text files for code agents. */
export async function importArchive(
  db: Db,
  bytes: Uint8Array,
  opts: ImportOptions = {},
): Promise<ImportResult> {
  const { parseAgentArchive } = await import("./archive.js");
  const parsed = parseAgentArchive(bytes);
  const result = await importPackage(db, parsed.manifest, opts);

  let filesStored = 0;
  // Files are stored ONLY for a fresh import. A re-import whose manifest
  // is unchanged must never silently replace a published version's code
  // (files are not covered by the manifest hash/signature).
  if (parsed.textFiles.size > 0 && result.status === "imported") {
    const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, result.agentSlug));
    const agent = agentRows[0];
    if (agent) {
      const vRows = await db
        .select()
        .from(agentVersions)
        .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, result.version)));
      const versionRow = vRows[0];
      if (versionRow) {
        for (const [path, content] of parsed.textFiles) {
          await db
            .insert(agentFiles)
            .values({ agentVersionId: versionRow.id, path, content })
            .onConflictDoUpdate({ target: [agentFiles.agentVersionId, agentFiles.path], set: { content } });
          filesStored += 1;
        }
      }
    }
  }
  return { ...result, archiveHash: parsed.archiveHash, entrypointPath: parsed.entrypointPath, filesStored };
}

export async function importPackage(
  db: Db,
  raw: unknown,
  opts: ImportOptions = {},
): Promise<ImportResult> {
  const manifest = validatePackage(raw);
  const hash = contentHashOf(manifest);
  const requireSignature = opts.requireSignature ?? false;

  if (requireSignature || opts.envelope) {
    if (!opts.envelope) {
      throw new ImportError("signature_missing", "A signature envelope is required to import this package.");
    }
    // Keys may be scoped per publisher ("<slug>:<keyId>"); when scoped
    // entries exist for this publisher, unscoped ones are ignored.
    const scopedPrefix = `${manifest.publisher.slug}:`;
    const hasScoped = Object.keys(opts.trustedKeys ?? {}).some((k) => k.startsWith(scopedPrefix));
    const publicKey = hasScoped
      ? opts.trustedKeys?.[`${scopedPrefix}${opts.envelope.keyId}`]
      : opts.trustedKeys?.[opts.envelope.keyId];
    if (!publicKey) {
      throw new ImportError("key_untrusted", `Signing key "${opts.envelope.keyId}" is not trusted.`);
    }
    if (!verifyManifest(manifest, opts.envelope, publicKey)) {
      throw new ImportError("signature_invalid", "Package signature does not match the manifest.");
    }
  }

  const [publisher] = await db
    .insert(publishers)
    .values({
      slug: manifest.publisher.slug,
      name: manifest.publisher.name,
      // Self-asserted verified claims are never trusted from a manifest.
      verified: false,
    })
    .onConflictDoUpdate({
      target: publishers.slug,
      set: { name: manifest.publisher.name },
    })
    .returning({ id: publishers.id });
  if (!publisher) throw new ImportError("server_error", "Publisher upsert returned nothing.");

  const [agent] = await db
    .insert(agents)
    .values({ slug: manifest.slug, publisherId: publisher.id, suspended: false })
    .onConflictDoUpdate({
      target: agents.slug,
      // Never reset suspension on import: a suspended agent stays
      // suspended until an operator explicitly reinstates it.
      set: { publisherId: publisher.id },
    })
    .returning({ id: agents.id });
  if (!agent) throw new ImportError("server_error", "Agent upsert returned nothing.");

  const existing = await db
    .select({ id: agentVersions.id, contentHash: agentVersions.contentHash, state: agentVersions.state })
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, manifest.version)));

  const currentEntry = manifest.versions.find((v) => v.current);
  if (existing[0]) {
    if (existing[0].contentHash === hash) {
      return {
        status: "unchanged",
        agentSlug: manifest.slug,
        version: manifest.version,
        contentHash: hash,
        state: existing[0].state,
      };
    }
    throw new ImportError(
      "version_conflict",
      `Version ${manifest.version} already exists with different content. Published history is immutable — bump the version.`,
    );
  }

  await db.insert(agentVersions).values({
    agentId: agent.id,
    version: manifest.version,
    manifest,
    changelog: currentEntry?.changelog ?? "",
    state: "submitted",
    contentHash: hash,
    embedding: embedText(manifestSearchText(manifest)),
  });

  await recordAudit(db, {
    actor: opts.actor ?? "admin-cli",
    action: "package.imported",
    target: "agent_version",
    inputSummary: {
      slug: manifest.slug,
      version: manifest.version,
      signed: Boolean(opts.envelope),
      contentHash: hash.slice(0, 12),
    },
    result: "ok",
  });

  return { status: "imported", agentSlug: manifest.slug, version: manifest.version, contentHash: hash, state: "submitted" };
}

export interface TransitionResult {
  agentSlug: string;
  version: string;
  state: string;
}

async function findVersion(db: Db, slug: string, version: string) {
  const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, slug));
  const agent = agentRows[0];
  if (!agent) throw new ImportError("not_found", "Agent not found.");
  const rows = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, version)));
  const row = rows[0];
  if (!row) throw new ImportError("not_found", "Version not found.");
  return row;
}

export async function transitionVersion(
  db: Db,
  slug: string,
  version: string,
  to: string,
  actor = "admin-cli",
): Promise<TransitionResult> {
  const row = await findVersion(db, slug, version);
  assertTransition(row.state, to);
  const patch: { state: string; publishedAt?: Date } = { state: to };
  if (to === "published" && !row.publishedAt) patch.publishedAt = new Date();
  await db.update(agentVersions).set(patch).where(eq(agentVersions.id, row.id));
  await recordAudit(db, {
    actor,
    action: `version.${to}`,
    target: "agent_version",
    inputSummary: { slug, version, from: row.state },
    result: "ok",
  });
  return { agentSlug: slug, version, state: to };
}

export async function updateDraftManifest(
  db: Db,
  slug: string,
  version: string,
  raw: unknown,
  actor = "admin-cli",
): Promise<{ contentHash: string }> {
  const manifest = validatePackage(raw);
  if (manifest.slug !== slug || manifest.version !== version) {
    throw new ImportError("manifest_mismatch", "Manifest slug/version do not match the target version.");
  }
  const row = await findVersion(db, slug, version);
  assertEditable(row.state);
  const hash = contentHashOf(manifest);
  const currentEntry = manifest.versions.find((v) => v.current);
  await db
    .update(agentVersions)
    .set({ manifest, changelog: currentEntry?.changelog ?? row.changelog, contentHash: hash })
    .where(eq(agentVersions.id, row.id));
  await recordAudit(db, {
    actor,
    action: "version.updated",
    target: "agent_version",
    inputSummary: { slug, version },
    result: "ok",
  });
  return { contentHash: hash };
}

// ---------------------------------------------------------------------------
// Public catalog reads (published + non-suspended only)
// ---------------------------------------------------------------------------

type PublishedRow = {
  agentId: string;
  slug: string;
  suspended: boolean;
  publisherId: string | null;
  version: string;
  versionId: string;
  publishedAt: Date | null;
  createdAt: Date;
  manifest: unknown;
  publisherSlug: string | null;
  publisherName: string | null;
  publisherVerified: boolean | null;
};

/** A-01 ordering: greatest publishedAt wins (rollback re-stamps it, so a
 * rolled-back version correctly becomes current again), then createdAt,
 * then version string. Null publishedAt sorts last. */
function isNewerPublished(a: PublishedRow, b: PublishedRow): boolean {
  const at = a.publishedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  const bt = b.publishedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  if (at !== bt) return at > bt;
  const ac = a.createdAt.getTime();
  const bc = b.createdAt.getTime();
  if (ac !== bc) return ac > bc;
  return a.version > b.version;
}

async function publishedRows(db: Db): Promise<Array<{ row: PublishedRow; manifest: AgentDetail }>> {
  const rows = await db
    .select({
      agentId: agents.id,
      slug: agents.slug,
      suspended: agents.suspended,
      publisherId: agents.publisherId,
      versionId: agentVersions.id,
      version: agentVersions.version,
      publishedAt: agentVersions.publishedAt,
      createdAt: agentVersions.createdAt,
      manifest: agentVersions.manifest,
      publisherSlug: publishers.slug,
      publisherName: publishers.name,
      publisherVerified: publishers.verified,
    })
    .from(agents)
    .innerJoin(agentVersions, eq(agentVersions.agentId, agents.id))
    .leftJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(and(eq(agentVersions.state, "published"), eq(agents.suspended, false)));

  // A-01: approve/scheduled-publish/rollback leave prior versions in state
  // `published`, so one agent can have several published rows. Public reads
  // must show ONE row per agent — the latest published. Read-side filter
  // only: version history and rollback semantics are unchanged.
  const latestByAgent = new Map<string, PublishedRow>();
  for (const r of rows) {
    const cur = latestByAgent.get(r.agentId);
    if (!cur || isNewerPublished(r, cur)) latestByAgent.set(r.agentId, r);
  }

  const out: Array<{ row: PublishedRow; manifest: AgentDetail }> = [];
  for (const r of latestByAgent.values()) {
    const parsed = AgentDetailSchema.safeParse(r.manifest);
    if (parsed.success) out.push({ row: r, manifest: parsed.data });
  }
  return out;
}

function toSummary(row: PublishedRow, m: AgentDetail): AgentSummary {
  return {
    id: row.agentId,
    slug: row.slug,
    name: m.name,
    tagline: m.tagline,
    avatarSeed: m.avatarSeed,
    publisher: {
      id: row.publisherId ?? m.publisher.id,
      slug: row.publisherSlug ?? m.publisher.slug,
      name: row.publisherName ?? m.publisher.name,
      verified: row.publisherVerified ?? m.publisher.verified,
    },
    categories: m.categories,
    pricing: m.pricing,
    rating: m.rating,
    ratingCount: m.ratingCount,
    successRate: m.successRate,
    successSample: m.successSample,
    capabilityTier: m.capabilityTier,
    autonomyLevel: m.autonomyLevel,
    avgTaskSeconds: m.avgTaskSeconds,
    costPerTaskMinor: m.costPerTaskMinor,
    languages: m.languages,
    contentRating: m.contentRating,
    regions: m.regions,
    updatedAt: m.updatedAt,
    version: row.version,
    runtimeKind: m.runtimeKind,
    toolsUsed: m.toolsUsed,
    // P2 C-3: pass the public runtimeLocations/local declaration
    // through verbatim (already validated by validatePackage at
    // import); omitted entirely when absent so cloud-only summaries
    // keep their exact prior shape.
    ...(m.runtimeLocations !== undefined ? { runtimeLocations: m.runtimeLocations } : {}),
    ...(m.local !== undefined ? { local: m.local } : {}),
  };
}

export interface CatalogQuery {
  q?: string;
  category?: string;
  pricingModel?: string;
  sort?: "relevance" | "name" | "newest" | "rating" | "success_rate" | "cheapest";
  limit: number;
  cursor?: string;
  minRating?: number;
  verified?: boolean;
  autonomy?: number;
  modelTier?: string;
  maxCostMinor?: number;
  maxTaskSeconds?: number;
}

export interface CatalogPage {
  items: AgentSummary[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number;
}

export function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const n = Number.parseInt(decoded, 10);
    if (!Number.isInteger(n) || n < 0 || String(n) !== decoded.trim()) {
      throw new Error("bad cursor");
    }
    return n;
  } catch {
    throw new ImportError("invalid_cursor", "Cursor is not valid.");
  }
}

export function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), "utf8").toString("base64url");
}

export async function listCatalog(db: Db, query: CatalogQuery): Promise<CatalogPage> {
  const all = await publishedRows(db);
  const q = query.q?.trim().toLowerCase();

  let filtered = all.map((e) => ({ e, summary: toSummary(e.row, e.manifest) }));
  if (q) {
    filtered = filtered.filter(({ e, summary }) =>
      [summary.name, summary.slug, summary.tagline, e.manifest.description, summary.publisher.name, ...summary.categories]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }
  if (query.category) {
    filtered = filtered.filter(({ summary }) => summary.categories.includes(query.category as string));
  }
  if (query.pricingModel) {
    filtered = filtered.filter(({ summary }) => summary.pricing.model === query.pricingModel);
  }
  if (query.minRating !== undefined) {
    filtered = filtered.filter(({ summary }) => summary.rating !== null && summary.rating >= query.minRating!);
  }
  if (query.verified !== undefined) {
    filtered = filtered.filter(({ summary }) => summary.publisher.verified === query.verified);
  }
  if (query.autonomy !== undefined) {
    filtered = filtered.filter(({ summary }) => summary.autonomyLevel === query.autonomy);
  }
  if (query.modelTier) {
    filtered = filtered.filter(({ summary }) => summary.capabilityTier === query.modelTier);
  }
  if (query.maxCostMinor !== undefined) {
    filtered = filtered.filter(({ summary }) => summary.costPerTaskMinor !== null && summary.costPerTaskMinor <= query.maxCostMinor!);
  }
  if (query.maxTaskSeconds !== undefined) {
    filtered = filtered.filter(({ summary }) => summary.avgTaskSeconds !== null && summary.avgTaskSeconds <= query.maxTaskSeconds!);
  }

  const sort = query.sort ?? "relevance";
  filtered.sort((a, b) => {
    if (sort === "name") return a.summary.name.localeCompare(b.summary.name);
    if (sort === "newest") {
      const at = a.e.row.publishedAt?.getTime() ?? 0;
      const bt = b.e.row.publishedAt?.getTime() ?? 0;
      return bt - at;
    }
    if (sort === "success_rate") {
      const ar = a.summary.successRate ?? -1;
      const br = b.summary.successRate ?? -1;
      if (br !== ar) return br - ar;
      return a.summary.name.localeCompare(b.summary.name);
    }
    if (sort === "cheapest") {
      const ac = a.summary.costPerTaskMinor ?? Number.POSITIVE_INFINITY;
      const bc = b.summary.costPerTaskMinor ?? Number.POSITIVE_INFINITY;
      if (ac !== bc) return ac - bc;
      return a.summary.name.localeCompare(b.summary.name);
    }
    // relevance/rating: highest rated first (unrated last), then name.
    const ar = a.summary.rating ?? -1;
    const br = b.summary.rating ?? -1;
    if (br !== ar) return br - ar;
    return a.summary.name.localeCompare(b.summary.name);
  });

  const offset = decodeCursor(query.cursor);
  const total = filtered.length;
  const slice = filtered.slice(offset, offset + query.limit);
  const hasMore = offset + slice.length < total;
  return {
    items: slice.map((s) => s.summary),
    nextCursor: hasMore ? encodeCursor(offset + slice.length) : null,
    hasMore,
    total,
  };
}

export async function getAgentDetail(
  db: Db,
  slug: string,
  version?: string,
): Promise<AgentDetail | null> {
  const agentRows = await db
    .select()
    .from(agents)
    .where(eq(agents.slug, slug));
  const agent = agentRows[0];
  if (!agent || agent.suspended) return null;

  const versionRows = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.state, "published")))
    .orderBy(desc(agentVersions.publishedAt));
  if (versionRows.length === 0) return null;

  const target = version ? versionRows.find((v) => v.version === version) : versionRows[0];
  if (!target) return null;

  const parsed = AgentDetailSchema.safeParse(target.manifest);
  if (!parsed.success) return null;

  const pubRows = agent.publisherId
    ? await db.select().from(publishers).where(eq(publishers.id, agent.publisherId))
    : [];
  const pub = pubRows[0];

  const detail: AgentDetail = {
    ...parsed.data,
    id: agent.id,
    publisher: pub
      ? { id: pub.id, slug: pub.slug, name: pub.name, verified: pub.verified }
      : parsed.data.publisher,
    versions: versionRows.map((v) => ({
      version: v.version,
      publishedAt: v.publishedAt ? v.publishedAt.toISOString() : "",
      changelog: v.changelog,
      current: v.id === target.id,
    })),
  };

  // D5 + H-4: only executor-path platform results replace
  // manifest-asserted scores for this exact version (latest per
  // suite). A qualifying row joins eval_results.detail.runId to a
  // completed deterministic eval_runs row whose detail.path is
  // "executor" — recorder/fake-echo results never surface as platform
  // scores. With no qualifying rows the manifest evalSuites stand.
  // Sample sizes stay available via GET /v1/agents/:slug/evals.
  const evalRows = await db
    .select()
    .from(evalResults)
    .where(and(eq(evalResults.agentId, agent.id), eq(evalResults.version, target.version)))
    .orderBy(desc(evalResults.createdAt));
  if (evalRows.length > 0) {
    const runIds = [
      ...new Set(
        evalRows
          .map((r) => (r.detail as { runId?: unknown } | null)?.runId)
          .filter((v): v is string => typeof v === "string" && v.length > 0),
      ),
    ];
    const qualifyingRunIds = new Set<string>();
    if (runIds.length > 0) {
      const runRows = await db.select().from(evalRuns).where(inArray(evalRuns.id, runIds));
      for (const run of runRows) {
        const runDetail = run.detail as { path?: unknown } | null;
        if (run.status === "completed" && run.reproducibility === "deterministic" && runDetail?.path === "executor") {
          qualifyingRunIds.add(run.id);
        }
      }
    }
    const qualifying = evalRows.filter((r) => {
      const runId = (r.detail as { runId?: unknown } | null)?.runId;
      return typeof runId === "string" && qualifyingRunIds.has(runId);
    });
    if (qualifying.length > 0) {
      const bySuite = new Map<string, (typeof qualifying)[number]>();
      for (const r of qualifying) {
        if (!bySuite.has(r.suiteName)) bySuite.set(r.suiteName, r);
      }
      detail.evalSuites = [...bySuite.values()].map((r) => ({
        name: r.suiteName,
        version: r.version,
        score: r.score / 10_000,
        date: r.createdAt.toISOString(),
      }));
    }
  }

  // D12 editorial surfacing: attach the platform curation record
  // (placement/label only) when one exists for this agent. Additive
  // and omitted when none is set. NOTE: the HTTP response schema
  // for this detail (AgentDetailSchema in routes/catalog.ts) does
  // not yet declare `editorial`, so Fastify serialization strips it
  // until the coordinator extends the contracts schema — the field
  // is present on the service-layer return value.
  try {
    const pickRows = await db
      .select({ placement: editorialPicks.placement, label: editorialPicks.label })
      .from(editorialPicks)
      .where(eq(editorialPicks.agentId, agent.id))
      .limit(1);
    const pick = pickRows[0];
    if (pick?.placement && pick?.label) {
      (detail as AgentDetail & { editorial?: { placement: string; label: string } }).editorial = {
        placement: pick.placement,
        label: pick.label,
      };
    }
  } catch (err) {
    // Pre-0030 databases have no editorial_picks table; catalog
    // reads must keep working there (editorial degrades to absent).
    const errText = `${String(err)} ${String((err as { cause?: unknown })?.cause ?? "")} ${String((err as { code?: unknown })?.code ?? "")}`;
    if (!/editorial_picks/.test(errText) && !/42P01/.test(errText)) throw err;
  }
  return detail;
}

export async function getPublisher(
  db: Db,
  slug: string,
): Promise<(Publisher & { agents?: AgentSummary[] }) | null> {
  const rows = await db.select().from(publishers).where(eq(publishers.slug, slug));
  const pub = rows[0];
  if (!pub) return null;
  const published = await publishedRows(db);
  const own = published.filter((p) => p.row.publisherSlug === slug);
  const agentCount = new Set(own.map((p) => p.row.agentId)).size;
  const publisher: Publisher & { agents?: AgentSummary[] } = {
    id: pub.id,
    slug: pub.slug,
    name: pub.name,
    verified: pub.verified,
    bio: pub.bio ?? undefined,
    websiteUrl: pub.websiteUrl ?? undefined,
    agentCount,
    agents: own
      .map((p) => toSummary(p.row, p.manifest))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
  return publisher;
}

export async function listCategories(
  db: Db,
): Promise<Array<{ name: string; count: number }>> {
  const published = await publishedRows(db);
  const counts = new Map<string, number>();
  for (const p of published) {
    for (const c of p.manifest.categories) counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
