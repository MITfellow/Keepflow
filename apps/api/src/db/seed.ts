import { and, eq } from "drizzle-orm";
import {
  AgentDetailSchema,
  type AgentDetail,
  type Pricing,
} from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import { contentHashOf } from "../catalog/canonical.js";
import { TOOL_SEEDS } from "../gateway/registry.js";
import { embedText, manifestSearchText } from "../search/embedding.js";
import { TEAM_SEEDS, importTeam } from "../teams/service.js";
import { closeDb, getDb, type Db } from "./client.js";
import { agents, agentVersions, publishers, tools } from "./schema.js";

/**
 * Seed pipeline (M0 → M2): reproducible first-party reference catalog.
 * Idempotent: publishers/agents upsert by slug; versions insert only
 * when (agent, version) is absent — a re-run is a no-op (M2 exit gate).
 * Every manifest is validated against the shared contract first.
 */

const PUBLISHED_AT = "2026-01-01T00:00:00.000Z";

/**
 * Launch guard (CLI entry only): the reference catalog below is demo
 * data, so `pnpm db:seed` refuses to run with NODE_ENV=production
 * unless ALLOW_DEMO_SEED=1 is set explicitly. Programmatic `runSeed`
 * callers (test fixtures) are not gated here — they must call this
 * predicate themselves when they act as an operator entrypoint.
 * No user accounts or credentials are seeded either way.
 */
export function assertSeedAllowed(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV === "production" && env.ALLOW_DEMO_SEED !== "1") {
    throw new Error(
      "Refusing to seed the demo catalog in production. " +
        "Set ALLOW_DEMO_SEED=1 only for an intentional demo/bootstrap seed, " +
        "and replace the sample publishers/agents with real catalog imports before public launch.",
    );
  }
}

interface PublisherSeed {
  slug: string;
  name: string;
  verified: boolean;
  bio: string;
}

export const PUBLISHER_SEEDS: PublisherSeed[] = [
  { slug: "harbor-labs", name: "Harbor Labs", verified: true, bio: "Productivity agents for calendar, notes, and follow-ups." },
  { slug: "northwind-systems", name: "Northwind Systems", verified: false, bio: "Research and planning agents for small teams." },
  { slug: "acme-intelligence", name: "Acme Intelligence", verified: true, bio: "Finance-operations agents with strict spend controls." },
];

type AgentSeed = {
  slug: string;
  name: string;
  tagline: string;
  publisherSlug: string;
  categories: string[];
  pricing: Pricing;
  capabilityTier: AgentDetail["capabilityTier"];
  autonomyLevel: number;
  rating: number | null;
  ratingCount: number;
  successRate: number | null;
  successSample: number;
  evalScore: number;
  permissions: AgentDetail["permissions"];
  description: string;
  canDo: string[];
};

export const AGENT_SEEDS: AgentSeed[] = [
  {
    slug: "harbor-calendar",
    name: "Harbor Calendar",
    tagline: "Plans your week around energy, deadlines, and buffer time.",
    publisherSlug: "harbor-labs",
    categories: ["productivity", "planning"],
    pricing: { model: "free", displayText: "Free" },
    capabilityTier: "balanced",
    autonomyLevel: 2,
    rating: 4.6,
    ratingCount: 128,
    successRate: 0.94,
    successSample: 412,
    evalScore: 0.91,
    permissions: [
      { scope: "calendar.read", resourcePattern: "primary", risk: "low", justification: "Needs to see existing events to plan around them.", alwaysRequiresApproval: false },
      { scope: "calendar.write", resourcePattern: "primary", risk: "medium", justification: "Proposes new events for your approval.", alwaysRequiresApproval: true },
    ],
    description: "Reads your calendar, drafts a weekly plan, and asks before changing anything.",
    canDo: ["Draft a weekly plan from your goals", "Find focus blocks and protect them", "Reschedule around conflicts with approval"],
  },
  {
    slug: "inbox-triage",
    name: "Inbox Triage",
    tagline: "Sorts the inbox, drafts replies, sends nothing without you.",
    publisherSlug: "harbor-labs",
    categories: ["productivity", "communication"],
    pricing: { model: "subscription", amountMinor: 900, currency: "USD", displayText: "$9/month" },
    capabilityTier: "fast-small",
    autonomyLevel: 2,
    rating: 4.4,
    ratingCount: 96,
    successRate: 0.91,
    successSample: 388,
    evalScore: 0.88,
    permissions: [
      { scope: "mail.read", resourcePattern: "primary inbox", risk: "medium", justification: "Reads message subjects and bodies to triage.", alwaysRequiresApproval: false },
      { scope: "mail.send", resourcePattern: "primary outbox", risk: "high", justification: "Drafts replies; sending always needs approval.", alwaysRequiresApproval: true },
    ],
    description: "Labels and summarises mail, prepares draft replies, and never sends on its own.",
    canDo: ["Summarise unread mail by thread", "Draft replies in your voice", "Flag messages that need a same-day answer"],
  },
  {
    slug: "research-digest",
    name: "Research Digest",
    tagline: "Turns long reading lists into a cited morning brief.",
    publisherSlug: "northwind-systems",
    categories: ["research"],
    pricing: { model: "subscription", amountMinor: 1400, currency: "USD", displayText: "$14/month" },
    capabilityTier: "deep-reasoning",
    autonomyLevel: 3,
    rating: null,
    ratingCount: 0,
    successRate: null,
    successSample: 0,
    evalScore: 0.84,
    permissions: [
      { scope: "web.read", resourcePattern: "public pages you provide", risk: "low", justification: "Fetches only the links you hand it.", alwaysRequiresApproval: false },
    ],
    description: "Reads the articles and papers you queue, then produces a cited brief with sources.",
    canDo: ["Summarise queued reading with citations", "Compare claims across sources", "Build a weekly topic digest"],
  },
  {
    slug: "expense-scout",
    name: "Expense Scout",
    tagline: "Catches duplicate charges and negotiates renewals.",
    publisherSlug: "acme-intelligence",
    categories: ["finance"],
    pricing: { model: "per_run", amountMinor: 50, currency: "USD", displayText: "$0.50 per run" },
    capabilityTier: "balanced",
    autonomyLevel: 2,
    rating: 4.2,
    ratingCount: 57,
    successRate: 0.89,
    successSample: 203,
    evalScore: 0.86,
    permissions: [
      { scope: "billing.read", resourcePattern: "connected accounts", risk: "medium", justification: "Reads charges to find duplicates.", alwaysRequiresApproval: false },
    ],
    description: "Scans connected billing for duplicates and price changes, and reports before acting.",
    canDo: ["Detect duplicate subscriptions", "Summarise month-over-month spend", "Draft cancellation requests for approval"],
  },
  {
    slug: "meeting-notes",
    name: "Meeting Notes",
    tagline: "Records decisions and owners from every meeting.",
    publisherSlug: "harbor-labs",
    categories: ["productivity"],
    pricing: { model: "free", displayText: "Free" },
    capabilityTier: "fast-small",
    autonomyLevel: 1,
    rating: 4.5,
    ratingCount: 210,
    successRate: 0.93,
    successSample: 640,
    evalScore: 0.9,
    permissions: [
      { scope: "docs.write", resourcePattern: "meeting notes folder", risk: "low", justification: "Writes notes only into the folder you choose.", alwaysRequiresApproval: false },
    ],
    description: "Turns transcripts into decisions, owners, and deadlines you can edit.",
    canDo: ["Extract decisions and action owners", "Draft follow-up messages", "Summarise open items across meetings"],
  },
  {
    slug: "trip-forge",
    name: "Trip Forge",
    tagline: "Builds day-by-day trips inside a budget you set.",
    publisherSlug: "northwind-systems",
    categories: ["travel"],
    pricing: { model: "usage", amountMinor: 150, currency: "USD", displayText: "$1.50 per plan" },
    capabilityTier: "balanced",
    autonomyLevel: 2,
    rating: null,
    ratingCount: 0,
    successRate: null,
    successSample: 0,
    evalScore: 0.81,
    permissions: [
      { scope: "travel.search", resourcePattern: "public schedules and prices", risk: "low", justification: "Searches public options; never books without approval.", alwaysRequiresApproval: false },
    ],
    description: "Drafts itineraries against a stated budget and leaves every booking to you.",
    canDo: ["Build a day-by-day itinerary", "Compare transport options by cost", "Keep the plan inside a stated budget"],
  },
  {
    slug: "scholar-scan",
    name: "Scholar Scan",
    tagline: "Answers questions from your own documents, with page citations.",
    publisherSlug: "northwind-systems",
    categories: ["research"],
    pricing: { model: "free", displayText: "Free" },
    capabilityTier: "deep-reasoning",
    autonomyLevel: 2,
    rating: null,
    ratingCount: 0,
    successRate: null,
    successSample: 0,
    evalScore: 0.85,
    permissions: [
      { scope: "files.read", resourcePattern: "chosen folder", risk: "low", justification: "Reads only the folder you choose to answer questions from your documents.", alwaysRequiresApproval: false },
    ],
    description: "Indexes the folder you choose and answers questions with citations to the exact pages used.",
    canDo: ["Answer questions from your documents with citations", "Find the page behind every claim", "Summarise a folder into themes"],
  },
  {
    slug: "brief-builder",
    name: "Brief Builder",
    tagline: "Turns messy notes into a polished one-page brief.",
    publisherSlug: "harbor-labs",
    categories: ["productivity", "writing"],
    pricing: { model: "subscription", amountMinor: 1100, currency: "USD", displayText: "$11/month" },
    capabilityTier: "balanced",
    autonomyLevel: 2,
    rating: 4.3,
    ratingCount: 64,
    successRate: 0.9,
    successSample: 180,
    evalScore: 0.87,
    permissions: [
      { scope: "docs.write", resourcePattern: "briefs folder", risk: "low", justification: "Writes finished briefs only into the briefs folder you choose.", alwaysRequiresApproval: false },
    ],
    description: "Collects your scattered notes and drafts a clean one-page brief you can edit before sharing.",
    canDo: ["Draft a one-page brief from notes", "Tighten structure and headings", "Prepare a shareable summary"],
  },
  {
    slug: "ledger-lookout",
    name: "Ledger Lookout",
    tagline: "Reconciles your books nightly and flags mismatches.",
    publisherSlug: "acme-intelligence",
    categories: ["finance"],
    pricing: { model: "per_run", amountMinor: 80, currency: "USD", displayText: "$0.80 per run" },
    capabilityTier: "balanced",
    autonomyLevel: 2,
    rating: null,
    ratingCount: 0,
    successRate: null,
    successSample: 0,
    evalScore: 0.83,
    permissions: [
      { scope: "sheets.read", resourcePattern: "finance spreadsheet", risk: "medium", justification: "Reads the finance spreadsheet you connect to reconcile entries.", alwaysRequiresApproval: false },
    ],
    description: "Reads your finance spreadsheet each night, matches entries, and reports mismatches for review.",
    canDo: ["Reconcile ledger entries nightly", "Flag unmatched transactions", "Summarise discrepancies by account"],
  },
  {
    slug: "wander-guide",
    name: "Wander Guide",
    tagline: "Builds walking routes with local stops and opening hours.",
    publisherSlug: "northwind-systems",
    categories: ["travel"],
    pricing: { model: "usage", amountMinor: 120, currency: "USD", displayText: "$1.20 per plan" },
    capabilityTier: "fast-small",
    autonomyLevel: 1,
    rating: null,
    ratingCount: 0,
    successRate: null,
    successSample: 0,
    evalScore: 0.82,
    permissions: [
      { scope: "search.web", resourcePattern: "public web", risk: "low", justification: "Searches public pages for stops, hours, and walking routes.", alwaysRequiresApproval: false },
    ],
    description: "Plans walkable routes through a neighborhood with opening hours checked against public sources.",
    canDo: ["Build a walking route with stops", "Check opening hours before visiting", "Adapt a route to your pace"],
  },
];

export function buildManifest(seed: AgentSeed, publisherId: string, publisher: PublisherSeed): AgentDetail {
  const base = `https://example.invalid/${seed.slug}`;
  return AgentDetailSchema.parse({
    id: seed.slug,
    slug: seed.slug,
    name: seed.name,
    tagline: seed.tagline,
    avatarSeed: seed.slug,
    publisher: { id: publisherId, slug: publisher.slug, name: publisher.name, verified: publisher.verified },
    categories: seed.categories,
    pricing: seed.pricing,
    rating: seed.rating,
    ratingCount: seed.ratingCount,
    successRate: seed.successRate,
    successSample: seed.successSample,
    capabilityTier: seed.capabilityTier,
    autonomyLevel: seed.autonomyLevel,
    avgTaskSeconds: 45,
    costPerTaskMinor: seed.pricing.amountMinor ?? null,
    languages: ["en"],
    contentRating: "everyone",
    regions: ["IN", "US"],
    updatedAt: PUBLISHED_AT,
    version: "1.0.0",
    description: seed.description,
    canDo: seed.canDo,
    limitations: ["Works only with data you connect or provide.", "Asks before any irreversible action."],
    toolsUsed: seed.permissions.map((p) => p.scope),
    permissions: seed.permissions,
    dataHandling: { retention: "30d", thirdPartySharing: false, usedForTraining: false },
    defaultApprovalMode: "ask_risky",
    runsCompleted: seed.successSample,
    chartPosition: null,
    versions: [
      { version: "1.0.0", publishedAt: PUBLISHED_AT, changelog: "Initial published version.", current: true },
    ],
    evalSuites: [{ name: "core", version: "1.0.0", score: seed.evalScore, date: PUBLISHED_AT }],
    runtimeKind: "declarative",
    supportUrl: `${base}/support`,
    privacyUrl: `${base}/privacy`,
    termsUrl: `${base}/terms`,
    statusUrl: `${base}/status`,
    sourceUrl: null,
    trialRunsLeft: null,
  });
}

export interface SeedResult {
  publishers: number;
  agents: number;
  versions: number;
}

export async function runSeed(db: Db): Promise<SeedResult> {
  const publisherIds = new Map<string, { id: string; seed: PublisherSeed }>();
  for (const p of PUBLISHER_SEEDS) {
    const [row] = await db
      .insert(publishers)
      .values({ slug: p.slug, name: p.name, verified: p.verified, bio: p.bio })
      .onConflictDoUpdate({
        target: publishers.slug,
        set: { name: p.name, verified: p.verified, bio: p.bio },
      })
      .returning({ id: publishers.id });
    if (!row) throw new Error(`seed: publisher ${p.slug} insert returned nothing`);
    publisherIds.set(p.slug, { id: row.id, seed: p });
  }

  let versionCount = 0;
  for (const seed of AGENT_SEEDS) {
    const pub = publisherIds.get(seed.publisherSlug);
    if (!pub) throw new Error(`seed: unknown publisher ${seed.publisherSlug}`);
    const manifest = buildManifest(seed, pub.id, pub.seed);
    const [agent] = await db
      .insert(agents)
      .values({ slug: seed.slug, publisherId: pub.id, suspended: false })
      .onConflictDoUpdate({
        target: agents.slug,
        set: { publisherId: pub.id, suspended: false },
      })
      .returning({ id: agents.id });
    if (!agent) throw new Error(`seed: agent ${seed.slug} insert returned nothing`);

    const existing = await db
      .select({ id: agentVersions.id })
      .from(agentVersions)
      .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, "1.0.0")));
    if (existing.length === 0) {
      await db.insert(agentVersions).values({
        agentId: agent.id,
        version: "1.0.0",
        manifest,
        changelog: "Initial published version.",
        state: "published",
        contentHash: contentHashOf(manifest),
        embedding: embedText(manifestSearchText(manifest)),
        publishedAt: new Date(PUBLISHED_AT),
      });
    }
    versionCount += 1;
  }

  await recordAudit(db, {
    actor: "seed",
    action: "db.seed",
    target: "catalog",
    inputSummary: { publishers: PUBLISHER_SEEDS.length, agents: AGENT_SEEDS.length },
    result: "ok",
  });

  // First-party tool registry (M6): idempotent upsert by slug.
  for (const t of TOOL_SEEDS) {
    await db
      .insert(tools)
      .values({ slug: t.slug, name: t.name, type: t.type, tagline: t.tagline, description: t.description, scopes: t.scopes })
      .onConflictDoUpdate({
        target: tools.slug,
        set: { name: t.name, type: t.type, tagline: t.tagline, description: t.description, scopes: t.scopes },
      });
  }

  // First-party teams (M11): validated DAG definitions, idempotent upsert.
  for (const def of TEAM_SEEDS) {
    await importTeam(db, def, "seed");
  }

  // Backfill embeddings for versions seeded before pgvector existed.
  const allVersions = await db.select().from(agentVersions);
  for (const v of allVersions) {
    if (v.embedding) continue;
    const m = v.manifest as Parameters<typeof manifestSearchText>[0];
    if (m && typeof m.name === "string") {
      await db
        .update(agentVersions)
        .set({ embedding: embedText(manifestSearchText(m)) })
        .where(eq(agentVersions.id, v.id));
    }
  }

  return { publishers: PUBLISHER_SEEDS.length, agents: AGENT_SEEDS.length, versions: versionCount };
}

async function main(): Promise<void> {
  try {
    assertSeedAllowed(process.env);
  } catch (err) {
    console.error(JSON.stringify({ msg: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  }
  if (process.env.NODE_ENV === "production") {
    console.warn(
      JSON.stringify({
        msg: "WARNING: seeding demo catalog in production (ALLOW_DEMO_SEED=1)",
        publishers: PUBLISHER_SEEDS.map((p) => p.slug),
        agents: AGENT_SEEDS.map((a) => a.slug),
        usersSeeded: 0,
        note: "No user accounts or credentials are seeded; publishers/agents/tools/teams only.",
      }),
    );
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error(JSON.stringify({ msg: "db:seed requires DATABASE_URL" }));
    process.exit(1);
  }
  const db = getDb(url);
  if (!db) process.exit(1);
  const result = await runSeed(db);
  console.log(JSON.stringify({ msg: "seed complete", ...result }));
  await closeDb();
}

const isMain = process.argv[1]?.endsWith("seed.ts") || process.argv[1]?.endsWith("seed.js");
if (isMain) {
  main().catch((err: unknown) => {
    console.error(JSON.stringify({ msg: "seed failed", error: String(err).slice(0, 300) }));
    process.exit(1);
  });
}

