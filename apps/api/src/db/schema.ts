import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * Core schema (M0 subset of docs/03-data-model.md).
 * Money is integer minor units everywhere. Published versions are
 * immutable (enforced in the service layer, M2+). Audit is append-only
 * with a hash chain (prev_hash → hash).
 */

export const userRoleEnum = pgEnum("user_role", ["user", "admin"]);
export const workspaceRoleEnum = pgEnum("workspace_role", ["owner", "admin", "member"]);
export const approvalModeEnum = pgEnum("approval_mode", [
  "ask_every_time",
  "ask_risky",
  "autonomous",
]);
export const runStatusEnum = pgEnum("run_status", [
  "queued",
  "starting",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "stopped",
  "expired",
]);
export const subscriptionStateEnum = pgEnum("subscription_state", [
  "pending",
  "active",
  "cancelled",
  "expired",
]);

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  role: userRoleEnum("role").notNull().default("user"),
  ...timestamps,
});

export const workspaces = pgTable("workspaces", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  ownerId: uuid("owner_id")
    .notNull()
    .references(() => users.id),
  /**
   * ADR-0010 consumer linkage only (nullable, no backfill in 0017):
   * links a consumer workspace to an organization record. It NEVER
   * grants org-data access and no org check is satisfied by it.
   */
  organizationId: uuid("organization_id").references(() => organizations.id, {
    onDelete: "restrict",
  }),
  countryRegion: text("country_region").notNull().default("IN"),
  defaultApprovalMode: approvalModeEnum("default_approval_mode")
    .notNull()
    .default("ask_risky"),
  killSwitchEnabled: boolean("kill_switch_enabled").notNull().default(false),
  ...timestamps,
});

export const workspaceMembers = pgTable("workspace_members", {
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  role: workspaceRoleEnum("role").notNull().default("member"),
  ...timestamps,
});

export const publishers = pgTable(
  "publishers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    verified: boolean("verified").notNull().default(false),
    bio: text("bio"),
    websiteUrl: text("website_url"),
    /**
     * Owning developer-portal organization (D2, migration 0019).
     * Nullable: legacy/imported publishers stay unowned (null) and are
     * never claimed by an organization. Org listing reads/writes join
     * through this column; it never grants cross-org access.
     */
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "restrict",
    }),
    ...timestamps,
  },
  (table) => [index("publishers_organization_idx").on(table.organizationId)],
);

export const agents = pgTable("agents", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  publisherId: uuid("publisher_id").references(() => publishers.id),
  ownerId: uuid("owner_id").references(() => users.id),
  suspended: boolean("suspended").notNull().default(false),
  ...timestamps,
});

export const agentVersions = pgTable(
  "agent_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id),
    version: text("version").notNull(),
    manifest: jsonb("manifest").notNull(),
    changelog: text("changelog").notNull().default(""),
    state: text("state").notNull().default("draft"),
    /** SHA-256 over canonical manifest JSON (import idempotency key, R-023). */
    contentHash: text("content_hash").notNull().default(""),
    /** SHA-256 over submitted ZIP bytes (0026; null for JSON-manifest submits). */
    archiveHash: text("archive_hash"),
    /** Local hashing embedding for semantic search (M13, pgvector). */
    embedding: vector("embedding", { dimensions: 384 }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    /**
     * Staged rollout + scheduling (D6, migration 0023): percent of
     * installs the version is live for (null = not staged yet),
     * rollout_state "full" | "staged" | "paused", and an approved
     * future publish time (the version stays "submitted" until due).
     */
    rolloutPercent: integer("rollout_percent"),
    rolloutState: text("rollout_state"),
    scheduledPublishAt: timestamp("scheduled_publish_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [unique("agent_versions_agent_version_unique").on(table.agentId, table.version)],
);

export const installations = pgTable(
  "installations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id),
    versionId: uuid("version_id").references(() => agentVersions.id),
    state: text("state").notNull().default("active"),
    approvalMode: approvalModeEnum("approval_mode").notNull().default("ask_risky"),
    spendCapMinor: bigint("spend_cap_minor", { mode: "number" }),
    customInstructions: text("custom_instructions"),
    ...timestamps,
  },
  (table) => [unique("installations_workspace_agent_unique").on(table.workspaceId, table.agentId)],
);

/** Schedules (M9): durable cron/once triggers per installation. All times UTC. */
export const schedules = pgTable("schedules", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  installationId: uuid("installation_id")
    .notNull()
    .references(() => installations.id),
  agentSlug: text("agent_slug").notNull(),
  task: text("task").notNull(),
  kind: text("kind").notNull(), // once | cron | trigger
  label: text("label").notNull(),
  cronExpr: text("cron_expr"),
  state: text("state").notNull().default("active"), // active | paused | deleted
  nextRunAt: timestamp("next_run_at", { withTimezone: true }),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  ...timestamps,
});

/** Waitlist signups (M9): one row per (agent, email). */
export const waitlist = pgTable(
  "waitlist",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentSlug: text("agent_slug").notNull(),
    email: text("email").notNull(),
    workspaceId: uuid("workspace_id").references(() => workspaces.id),
    ...timestamps,
  },
  (table) => [unique("waitlist_agent_email_unique").on(table.agentSlug, table.email)],
);

/** Append-only run event log (M7): seq-ordered, contract-typed payloads. */
export const runEvents = pgTable("run_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  runId: uuid("run_id")
    .notNull()
    .references(() => runs.id),
  seq: integer("seq").notNull(),
  type: text("type").notNull(),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const runs = pgTable(
  "runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    installationId: uuid("installation_id").references(() => installations.id),
    agentId: uuid("agent_id").references(() => agents.id),
    task: text("task").notNull(),
    status: runStatusEnum("status").notNull().default("queued"),
    costMinor: bigint("cost_minor", { mode: "number" }).notNull().default(0),
    idempotencyKey: text("idempotency_key"),
    input: jsonb("input"),
    output: jsonb("output"),
    checkpoint: jsonb("checkpoint"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /**
     * Run provenance (D4, migration 0021): "production" for consumer
     * runs, "developer_test" for Portal Studio playground runs.
     * `organizationId` tags developer_test runs with their owning org
     * (null for production runs) so Studio reads stay org-scoped.
     */
    source: text("source").notNull().default("production"),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "restrict",
    }),
    ...timestamps,
  },
  (table) => [index("runs_organization_source_idx").on(table.organizationId, table.source)],
);

export const approvals = pgTable("approvals", {
  id: uuid("id").primaryKey().defaultRandom(),
  runId: uuid("run_id")
    .notNull()
    .references(() => runs.id),
  title: text("title").notNull(),
  preview: text("preview").notNull(),
  details: jsonb("details").notNull(),
  risk: text("risk").notNull().default("medium"),
  state: text("state").notNull().default("pending"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  /** Creator actor email (self-approval guard, M13 review). */
  createdByActor: text("created_by_actor").notNull().default(""),
  ...timestamps,
});

export const auditEvents = pgTable("audit_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").references(() => workspaces.id),
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  target: text("target").notNull(),
  inputSummary: jsonb("input_summary").notNull().default({}),
  result: text("result").notNull(),
  prevHash: text("prev_hash").notNull().default(""),
  hash: text("hash").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

export const subscriptions = pgTable("subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  planId: text("plan_id").notNull(),
  priceMinor: bigint("price_minor", { mode: "number" }).notNull(),
  currency: text("currency").notNull().default("USD"),
  state: subscriptionStateEnum("state").notNull().default("active"),
  renewsAt: timestamp("renews_at", { withTimezone: true }),
  cancelAt: timestamp("cancel_at", { withTimezone: true }),
  ...timestamps,
});

export const paymentMethods = pgTable("payment_methods", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  provider: text("provider").notNull(),
  brand: text("brand").notNull(),
  last4: text("last4").notNull(),
  expMonth: integer("exp_month"),
  expYear: integer("exp_year"),
  isDefault: boolean("is_default").notNull().default(false),
  ...timestamps,
});

export const ledgerEntries = pgTable("ledger_entries", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  /** Double-entry account: credits (spendable) | revenue | clearing. */
  account: text("account").notNull().default("credits"),
  /** Shared by the balanced pair of a transaction (sum per tx = 0). */
  txId: text("tx_id").notNull().default(""),
  kind: text("kind").notNull(),
  label: text("label").notNull(),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: text("currency").notNull().default("USD"),
  idempotencyKey: text("idempotency_key"),
  ...timestamps,
});

/** Credit holds (M8): reserved balance for in-flight runs. */
export const creditHolds = pgTable("credit_holds", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  runId: uuid("run_id").references(() => runs.id),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  capturedMinor: bigint("captured_minor", { mode: "number" }),
  state: text("state").notNull().default("held"), // held | captured | released
  idempotencyKey: text("idempotency_key"),
  ...timestamps,
});

/** Invoices (M8): one per charge attempt; paid via webhook. */
export const invoices = pgTable("invoices", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  subscriptionId: uuid("subscription_id").references(() => subscriptions.id),
  kind: text("kind").notNull().default("topup"), // topup | subscription
  planId: text("plan_id"),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: text("currency").notNull().default("USD"),
  state: text("state").notNull().default("open"), // open | paid | void
  providerRef: text("provider_ref"),
  ...timestamps,
});

/** Webhook dedupe log (M8): (provider, eventId) unique — replays are no-ops. */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider").notNull(),
    eventId: text("event_id").notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("webhook_events_provider_event_unique").on(table.provider, table.eventId)],
);

/** Redemption codes (M8): only SHA-256 hashes stored. */
export const redemptionCodes = pgTable("redemption_codes", {
  id: uuid("id").primaryKey().defaultRandom(),
  codeHash: text("code_hash").notNull().unique(),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: text("currency").notNull().default("USD"),
  redeemedByWorkspaceId: uuid("redeemed_by_workspace_id").references(() => workspaces.id),
  redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  ...timestamps,
});

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const workspaceInvites = pgTable("workspace_invites", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  email: text("email").notNull(),
  role: workspaceRoleEnum("role").notNull().default("member"),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  ...timestamps,
});

/**
 * Permission grants (M5 kernel): user-approved scopes per workspace.
 * `frozenSnapshot` captures the grant terms at approval time; if the
 * live grant later diverges from its frozen snapshot, policy requires
 * fresh re-approval instead of silently widening access.
 */
export const grants = pgTable("grants", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  installationId: uuid("installation_id").references(() => installations.id),
  agentSlug: text("agent_slug"),
  scope: text("scope").notNull(),
  resourcePattern: text("resource_pattern").notNull(),
  risk: text("risk").notNull().default("medium"),
  state: text("state").notNull().default("active"), // active | revoked
  frozen: boolean("frozen").notNull().default(false),
  frozenSnapshot: jsonb("frozen_snapshot"),
  ...timestamps,
});

/** First-party tool registry (M6): generic names, seeded idempotently. */
export const tools = pgTable("tools", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  type: text("type").notNull(), // integration | skill | connector | browser | runtime | knowledge
  tagline: text("tagline").notNull(),
  description: text("description").notNull(),
  scopes: jsonb("scopes").notNull().default([]),
  ...timestamps,
});

/** Workspace tool connections (M6): credentials exist only as vault ciphertext. */
export const toolConnections = pgTable("tool_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  toolId: uuid("tool_id")
    .notNull()
    .references(() => tools.id),
  provider: text("provider").notNull().default("stand-in"),
  state: text("state").notNull().default("connected"), // connected | revoked | expired
  scopes: jsonb("scopes").notNull().default([]),
  vaultCiphertext: text("vault_ciphertext").notNull().default(""),
  ...timestamps,
});

/** Reviews (M10): one per user per agent (upsert), verifiedRun computed. */
export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    stars: integer("stars").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    tags: jsonb("tags").notNull().default([]),
    publisherResponse: text("publisher_response"),
    ...timestamps,
  },
  (table) => [unique("reviews_user_agent_unique").on(table.userId, table.agentId)],
);

/** Helpful votes (M10): toggle rows. */
export const reviewVotes = pgTable(
  "review_votes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reviewId: uuid("review_id")
      .notNull()
      .references(() => reviews.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [unique("review_votes_review_user_unique").on(table.reviewId, table.userId)],
);

/** Eval results (M10): reproducible suite runs stored with sample size. */
export const evalResults = pgTable("eval_results", {
  id: uuid("id").primaryKey().defaultRandom(),
  agentId: uuid("agent_id")
    .notNull()
    .references(() => agents.id),
  version: text("version").notNull(),
  suiteName: text("suite_name").notNull(),
  /** Provenance (0026): exact suite + requesting org (null = platform/legacy rows). */
  suiteId: uuid("suite_id").references(() => evalSuites.id, { onDelete: "restrict" }),
  organizationId: uuid("organization_id").references(() => organizations.id, { onDelete: "restrict" }),
  score: integer("score").notNull(), // basis points 0..10000
  sampleSize: integer("sample_size").notNull(),
  detail: jsonb("detail").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Teams (M11): validated DAG definitions; runs ride the runs table. */
export const teams = pgTable("teams", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  summary: text("summary").notNull(),
  definition: jsonb("definition").notNull(),
  costPerRunMinor: bigint("cost_per_run_minor", { mode: "number" }).notNull().default(0),
  ...timestamps,
});

/** Notifications (M12): per-member rows created by platform events. */
export const notifications = pgTable("notifications", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id")
    .notNull()
    .references(() => workspaces.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  title: text("title").notNull(),
  body: text("body").notNull(),
  runId: uuid("run_id").references(() => runs.id),
  readAt: timestamp("read_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Shared rate-limit hits (M13): DB-backed so limits hold across processes. */
export const rateLimitHits = pgTable("rate_limit_hits", {
  id: uuid("id").primaryKey().defaultRandom(),
  ip: text("ip").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Package files for code agents (M13): text files extracted from the
 *  uploaded archive, executed only inside the WSL2 sandbox. */
export const agentFiles = pgTable(
  "agent_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentVersionId: uuid("agent_version_id")
      .notNull()
      .references(() => agentVersions.id),
    path: text("path").notNull(),
    content: text("content").notNull(),
    ...timestamps,
  },
  (table) => [unique("agent_files_version_path_unique").on(table.agentVersionId, table.path)],
);

/* ------------------------------------------------------------------ */
/* Developer Portal organizations (D1 core, ADR-0010, migration 0017).
   Organizations are a publisher tenant layered BESIDE workspaces:
   workspaces stay the consumer tenant. FKs are restrictive (no
   cascade deletes). RLS policies are appended in migration 0017
   (lax when the app.org_id GUC is unset — see that file).           */
/* ------------------------------------------------------------------ */

export const organizationStatusEnum = pgEnum("organization_status", ["active", "closed"]);
export const organizationVerificationStateEnum = pgEnum("organization_verification_state", [
  "unverified",
  "pending",
  "verified",
  "rejected",
  "revoked",
  "suspended",
]);
export const organizationRoleEnum = pgEnum("organization_role", [
  "owner",
  "admin",
  "developer",
  "analyst",
  "support",
  "billing",
  "readonly",
]);
export const organizationDomainStatusEnum = pgEnum("organization_domain_status", [
  "pending",
  "verified",
  "failed",
]);
export const agreementKindEnum = pgEnum("agreement_kind", [
  "publisher_agreement",
  "monetization_addendum",
  "data_processing_addendum",
]);
export const agreementStatusEnum = pgEnum("agreement_status", ["draft", "published"]);

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  /** Optional public profile blurb (portal /join + settings); null until set. */
  description: text("description"),
  countryRegion: text("country_region").notNull().default("IN"),
  type: text("type").notNull().default("company"),
  status: organizationStatusEnum("status").notNull().default("active"),
  verificationState: organizationVerificationStateEnum("verification_state")
    .notNull()
    .default("unverified"),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  /** Optimistic-concurrency version surfaced as ETag on /dev/v1. */
  version: integer("version").notNull().default(1),
  /**
   * Live-test opt-in (D4, migration 0021): owner/admin must enable
   * before Portal Studio playground live-test runs execute for real.
   * Defaults false; Studio reads check it server-side every run.
   */
  liveTestEnabled: boolean("live_test_enabled").notNull().default(false),
  ...timestamps,
});

export const organizationMembers = pgTable(
  "organization_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    role: organizationRoleEnum("role").notNull(),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique("organization_members_org_user_unique").on(table.organizationId, table.userId),
    index("organization_members_user_idx").on(table.userId),
  ],
);

export const organizationInvitations = pgTable(
  "organization_invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    email: text("email").notNull(),
    role: organizationRoleEnum("role").notNull(),
    /** SHA-256 hex of the bearer token; the token itself is shown once. */
    tokenHash: text("token_hash").notNull().unique(),
    invitedBy: uuid("invited_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index("organization_invitations_org_expires_idx").on(table.organizationId, table.expiresAt),
    // One live invitation per (org, email); resend revokes the prior row.
    uniqueIndex("organization_invitations_live_org_email_unique")
      .on(table.organizationId, table.email)
      .where(sql`${table.revokedAt} IS NULL AND ${table.acceptedAt} IS NULL`),
  ],
);

export const organizationDomains = pgTable(
  "organization_domains",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    domain: text("domain").notNull(),
    status: organizationDomainStatusEnum("status").notNull().default("pending"),
    verificationToken: text("verification_token").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique("organization_domains_org_domain_unique").on(table.organizationId, table.domain),
    index("organization_domains_domain_idx").on(table.domain),
  ],
);

/** Platform-global agreement texts (no org column; acceptances are org-scoped). */
export const agreements = pgTable(
  "agreements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: agreementKindEnum("kind").notNull(),
    version: text("version").notNull(),
    bodyMd: text("body_md").notNull().default(""),
    status: agreementStatusEnum("status").notNull().default("draft"),
    effectiveAt: timestamp("effective_at", { withTimezone: true }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [unique("agreements_kind_version_unique").on(table.kind, table.version)],
);

export const agreementAcceptances = pgTable(
  "agreement_acceptances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    agreementId: uuid("agreement_id")
      .notNull()
      .references(() => agreements.id, { onDelete: "restrict" }),
    typedName: text("typed_name").notNull(),
    ipHash: text("ip_hash"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (table) => [
    unique("agreement_acceptances_org_agreement_unique").on(
      table.organizationId,
      table.agreementId,
    ),
  ],
);

/**
 * TOTP enrollment (D1): one row per user. `secret_encrypted` holds a
 * gateway-vault envelope (AES-256-GCM), never plaintext base32;
 * `recovery_hashes` holds SHA-256 hex digests of single-use recovery
 * codes. Written by the DB-backed TwoFactorStore (auth/totpStore.ts).
 */
export const userTotp = pgTable("user_totp", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "restrict" }),
  secretEncrypted: text("secret_encrypted"),
  recoveryHashes: text("recovery_hashes").array().notNull().default(sql`'{}'::text[]`),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  /** Last accepted TOTP time-step; replayed steps are rejected. */
  lastUsedStep: integer("last_used_step"),
  ...timestamps,
});

/**
 * Scoped API tokens (D1 server-side mint/revoke; full CLI surface D7).
 * Only the SHA-256 hash is stored; plaintext is shown once at mint.
 * `scopes` values are the closed ADR-0008 set, validated in service.
 */
export const apiTokens = pgTable(
  "api_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    index("api_tokens_org_idx").on(table.organizationId),
    index("api_tokens_hash_idx").on(table.tokenHash),
  ],
);

/**
 * Listing preview tokens (D2, migration 0019): short-lived (≤15 min)
 * shareable links that resolve a draft listing to anyone holding the
 * token. Only the SHA-256 hash of the bearer token is stored; the
 * plaintext is shown once at mint. FKs are restrictive.
 */
export const listingPreviewTokens = pgTable(
  "listing_preview_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    version: text("version").notNull(),
    /** SHA-256 hex of the bearer token; the token itself is shown once. */
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("listing_preview_tokens_org_idx").on(table.organizationId),
    index("listing_preview_tokens_agent_idx").on(table.agentId),
  ],
);

/**
 * Transactional outbox (D3, migration 0020): release lifecycle events
 * written in the same transaction as the state change they describe.
 * `published_at` is set by the relay once delivered; the per-row
 * update guards on `published_at IS NULL`, so draining twice never
 * moves a stamp. Payloads carry safe summaries only (no secrets).
 */
export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    aggregateType: text("aggregate_type").notNull(),
    aggregateId: uuid("aggregate_id").notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload").notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
  },
  (table) => [
    index("outbox_events_published_created_idx").on(table.publishedAt, table.createdAt),
    index("outbox_events_aggregate_created_idx").on(
      table.aggregateType,
      table.aggregateId,
      table.createdAt,
      table.id,
    ),
  ],
);

/**
 * Multipart upload sessions (D3, migration 0020): one row per
 * in-flight ZIP upload. Part bytes live on disk under
 * UPLOAD_DIR/<session id>/; only hashes/sizes are rows here.
 * FKs are restrictive on the org/user side.
 */
export const uploadSessions = pgTable(
  "upload_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    filename: text("filename").notNull(),
    totalSize: bigint("total_size", { mode: "number" }).notNull(),
    partSize: integer("part_size").notNull(),
    status: text("status").notNull().default("open"), // open | completed
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("upload_sessions_org_status_expires_idx").on(
      table.organizationId,
      table.status,
      table.expiresAt,
    ),
  ],
);

/** Uploaded parts (D3, migration 0020): composite PK, cascade with session. */
export const uploadParts = pgTable(
  "upload_parts",
  {
    sessionId: uuid("session_id")
      .notNull()
      .references(() => uploadSessions.id, { onDelete: "cascade" }),
    partNumber: integer("part_number").notNull(),
    sha256: text("sha256").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.partNumber] })],
);

/**
 * Per-organization release signing keys (D3, migration 0020): public
 * Ed25519 keys trusted to sign manifests for this org. `keyId` is the
 * first 16 hex chars of SHA-256(publicKeyPem); revoked keys never
 * verify again. FKs are restrictive.
 */
export const orgSigningKeys = pgTable(
  "org_signing_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    label: text("label").notNull(),
    keyId: text("key_id").notNull(),
    publicKeyPem: text("public_key_pem").notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("org_signing_keys_org_key_unique").on(table.organizationId, table.keyId),
    index("org_signing_keys_org_idx").on(table.organizationId),
  ],
);

/**
 * Per-organization tool registry (D4, migration 0021): tools a
 * publisher declares for their agents (slug, covered scopes, risk,
 * optional public https endpoint). `enabled=false` is a soft disable
 * (row kept for audit/history). FKs are restrictive; (org, slug) is
 * unique so a slug can never be silently repointed.
 */
export const orgTools = pgTable(
  "org_tools",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    slug: text("slug").notNull(),
    name: text("name"),
    description: text("description").default(""),
    scopes: jsonb("scopes").notNull().default(sql`'[]'::jsonb`),
    risk: text("risk").notNull().default("medium"),
    endpointUrl: text("endpoint_url"),
    enabled: boolean("enabled").default(true),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    ...timestamps,
  },
  (table) => [
    unique("org_tools_organization_slug_unique").on(table.organizationId, table.slug),
    index("org_tools_organization_idx").on(table.organizationId),
  ],
);

/**
 * Eval suites (D5, migration 0022): named task sets a publisher runs
 * against their agent. `organization_id` null = platform suite
 * (seeded mandatory baselines: core-tasks-v1, safety-baseline-v1);
 * org suites are owned by one organization. Cases are
 * { task, expectContains } JSONB validated in the service layer;
 * graders are "contains" (default) or "completes". FKs restrictive.
 */
export const evalSuites = pgTable(
  "eval_suites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "restrict",
    }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    cases: jsonb("cases").notNull(),
    grader: text("grader").notNull().default("contains"),
    mandatory: boolean("mandatory").notNull().default(false),
    suiteVersion: text("suite_version").notNull().default("1"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    ...timestamps,
  },
  (table) => [
    unique("eval_suites_organization_slug_unique").on(table.organizationId, table.slug),
    uniqueIndex("eval_suites_platform_slug_unique")
      .on(table.slug)
      .where(sql`${table.organizationId} IS NULL`),
    index("eval_suites_organization_idx").on(table.organizationId),
  ],
);

/**
 * Eval run records (D5, migration 0022): one row per suite execution
 * against one agent version. `organization_id` is the requesting org
 * (null for platform/admin runs). `reproducibility` is "deterministic"
 * (deterministic-fake provider or recorder path) or "flaky" (real
 * provider); only deterministic runs also land in eval_results for
 * storefront scores. Score is integer basis points 0..10000.
 */
export const evalRuns = pgTable(
  "eval_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    suiteId: uuid("suite_id")
      .notNull()
      .references(() => evalSuites.id, { onDelete: "restrict" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    version: text("version"),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "restrict",
    }),
    status: text("status").notNull().default("queued"),
    scoreBp: integer("score_bp"),
    sampleSize: integer("sample_size").notNull().default(0),
    reproducibility: text("reproducibility").notNull().default("deterministic"),
    detail: jsonb("detail").notNull().default(sql`'{}'::jsonb`),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("eval_runs_suite_created_idx").on(table.suiteId, table.createdAt),
    index("eval_runs_agent_created_idx").on(table.agentId, table.createdAt),
  ],
);

/* ------------------------------------------------------------------ */
/* Review Console (D6, migration 0023): reviewer SSO + hardware-key   */
/* enrollment (reviewer_access / reviewer_credentials), decision      */
/* records with public/internal notes kept separate (review_decisions */
/* reviewer_user_id nullable for system scheduled-publish rows),      */
/* publisher<->reviewer threads (review_messages), and org discipline */
/* (strikes / appeals). FKs restrictive except reviewer enrollment,   */
/* which cascades with the reviewer user.                             */
/* ------------------------------------------------------------------ */

export const reviewerAccess = pgTable("reviewer_access", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  tier: text("tier").notNull(), // standard | senior
  ssoSubject: text("sso_subject"),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const reviewerCredentials = pgTable(
  "reviewer_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    credentialId: text("credential_id").notNull().unique(),
    publicKeyPem: text("public_key_pem").notNull(),
    signCount: bigint("sign_count", { mode: "number" }).notNull().default(0),
    label: text("label"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [index("reviewer_credentials_user_idx").on(table.userId)],
);

export const reviewDecisions = pgTable(
  "review_decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentVersionId: uuid("agent_version_id")
      .notNull()
      .references(() => agentVersions.id, { onDelete: "restrict" }),
    reviewerUserId: uuid("reviewer_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    tier: text("tier"),
    decision: text("decision").notNull(), // published|scheduled|changes_requested|rejected|suspended
    publicMessage: text("public_message").notNull().default(""),
    internalNotes: text("internal_notes").notNull().default(""),
    requiresReapproval: boolean("requires_reapproval").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("review_decisions_version_created_idx").on(table.agentVersionId, table.createdAt)],
);

export const reviewMessages = pgTable(
  "review_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    decisionId: uuid("decision_id")
      .notNull()
      .references(() => reviewDecisions.id, { onDelete: "restrict" }),
    authorKind: text("author_kind").notNull(), // reviewer | publisher
    authorId: text("author_id"),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("review_messages_decision_created_idx").on(table.decisionId, table.createdAt)],
);

export const strikes = pgTable(
  "strikes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "restrict" }),
    reason: text("reason").notNull(),
    issuedBy: uuid("issued_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("strikes_organization_idx").on(table.organizationId)],
);

export const appeals = pgTable(
  "appeals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    strikeId: uuid("strike_id")
      .notNull()
      .references(() => strikes.id, { onDelete: "restrict" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    submittedBy: uuid("submitted_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    body: text("body").notNull(),
    status: text("status").notNull().default("open"), // open | decided
    outcome: text("outcome"), // uphold | overturn
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "restrict" }),
    decisionMessage: text("decision_message").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (table) => [index("appeals_status_created_idx").on(table.status, table.createdAt)],
);

/* Portal D8-D12 tables (folded in D13): definitions copied verbatim
 * from the feature-local pgTable blocks in pricing/pricing.ts (D8,
 * migration 0024), finance/service.ts (D9, migrations 0028/0031),
 * analytics/service.ts (D10, migration 0025), engagement/service.ts
 * (D11, migration 0029), preview/service.ts (D12, migration 0030)
 * and auth/oidcExchange.ts (D7, migration 0027). Services now import
 * (and re-export for their existing callers) these central tables. */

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

export const pricingPlans = pgTable(
  "pricing_plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    model: text("model").notNull(),
    amountMinor: integer("amount_minor"),
    currency: text("currency"),
    displayText: text("display_text").notNull(),
    trialRunCount: integer("trial_run_count").notNull().default(0),
    maxCostPerRunMinor: integer("max_cost_per_run_minor"),
    effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("pricing_plans_agent_effective_idx").on(table.agentId, table.effectiveAt),
    index("pricing_plans_organization_idx").on(table.organizationId),
  ],
);

export const promoCodes = pgTable(
  "promo_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    codeHash: text("code_hash").notNull(),
    kind: text("kind").notNull(), // percent_off | amount_off_minor
    value: integer("value").notNull(),
    maxRedemptions: integer("max_redemptions"),
    redeemedCount: integer("redeemed_count").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("promo_codes_organization_hash_unique").on(table.organizationId, table.codeHash),
    index("promo_codes_organization_idx").on(table.organizationId),
  ],
);

export const promoRedemptions = pgTable(
  "promo_redemptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    promoId: uuid("promo_id")
      .notNull()
      .references(() => promoCodes.id, { onDelete: "restrict" }),
    // Consumer workspace id as plain text (see migration 0024 header).
    workspaceId: text("workspace_id").notNull(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("promo_redemptions_promo_workspace_unique").on(table.promoId, table.workspaceId),
    index("promo_redemptions_promo_idx").on(table.promoId),
  ],
);

export const publisherStatements = pgTable(
  "publisher_statements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    period: text("period").notNull(), // YYYY-MM
    currency: text("currency").notNull().default("USD"),
    grossMinor: bigint("gross_minor", { mode: "number" }).notNull(),
    feeMinor: bigint("fee_minor", { mode: "number" }).notNull(),
    netMinor: bigint("net_minor", { mode: "number" }).notNull(),
    status: text("status").notNull().default("draft"), // draft | finalized
    document: jsonb("document").notNull().default({}),
    generatedBy: uuid("generated_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
  },
  (table) => [
    unique("publisher_statements_org_period_currency_unique").on(
      table.organizationId,
      table.period,
      table.currency,
    ),
  ],
);

export const payouts = pgTable(
  "payouts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    statementId: uuid("statement_id")
      .notNull()
      .references(() => publisherStatements.id, { onDelete: "restrict" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull().default("USD"),
    provider: text("provider").notNull().default("test_mode"),
    status: text("status").notNull().default("pending"), // pending | paid | failed | held
    providerRef: text("provider_ref"),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
  },
  (table) => [
    unique("payouts_statement_unique").on(table.statementId),
    index("payouts_organization_idx").on(table.organizationId),
  ],
);

export const financeHolds = pgTable(
  "finance_holds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    reason: text("reason").notNull(),
    active: boolean("active").notNull().default(true),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
  },
  (table) => [
    index("finance_holds_organization_active_idx").on(table.organizationId, table.active),
  ],
);

export const financeDisputes = pgTable(
  "finance_disputes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    statementId: uuid("statement_id").references(() => publisherStatements.id, { onDelete: "restrict" }),
    payoutId: uuid("payout_id").references(() => payouts.id, { onDelete: "restrict" }),
    kind: text("kind").notNull(), // refund | chargeback | payout_failure
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull().default("USD"),
    status: text("status").notNull().default("open"), // open | resolved | rejected
    resolutionNote: text("resolution_note").notNull().default(""),
    reversalTxId: text("reversal_tx_id"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    index("finance_disputes_organization_idx").on(table.organizationId),
    index("finance_disputes_organization_status_idx").on(table.organizationId, table.status),
  ],
);

export const agentMetricRollups = pgTable(
  "agent_metric_rollups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "restrict",
    }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    agentSlug: text("agent_slug").notNull(),
    version: text("version"),
    metric: text("metric").notNull(),
    valueBp: integer("value_bp").notNull(),
    sampleSize: integer("sample_size").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    windowEnd: timestamp("window_end", { withTimezone: true }).notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("agent_metric_rollups_agent_metric_window_unique").on(
      table.agentId,
      table.metric,
      table.windowEnd,
    ),
    index("agent_metric_rollups_organization_idx").on(table.organizationId),
    index("agent_metric_rollups_slug_window_idx").on(table.agentSlug, table.windowEnd),
  ],
);

export const reports = pgTable(
  "reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    version: text("version"),
    reporterUserId: uuid("reporter_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    reason: text("reason").notNull(),
    details: text("details").notNull().default(""),
    status: text("status").notNull().default("open"), // open|triaged|resolved|dismissed
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("reports_status_created_idx").on(table.status, table.createdAt),
    index("reports_agent_created_idx").on(table.agentId, table.createdAt),
  ],
);

export const reviewResponses = pgTable(
  "review_responses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reviewId: uuid("review_id")
      .notNull()
      .references(() => reviews.id, { onDelete: "restrict" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    authorUserId: uuid("author_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("review_responses_review_id_unique").on(table.reviewId),
    index("review_responses_organization_idx").on(table.organizationId),
  ],
);

export const supportThreads = pgTable(
  "support_threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "restrict" }),
    consumerWorkspaceId: text("consumer_workspace_id").notNull(),
    subject: text("subject").notNull(),
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("support_threads_organization_created_idx").on(table.organizationId, table.createdAt),
    index("support_threads_consumer_workspace_idx").on(table.consumerWorkspaceId),
  ],
);

export const supportMessages = pgTable(
  "support_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => supportThreads.id, { onDelete: "cascade" }),
    authorKind: text("author_kind").notNull(), // consumer | publisher
    authorId: text("author_id").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("support_messages_thread_created_idx").on(table.threadId, table.createdAt, table.id)],
);

export const runShares = pgTable(
  "run_shares",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    tokenHash: text("token_hash").notNull().unique(),
    scope: text("scope").notNull().default("summary"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("run_shares_run_idx").on(table.runId)],
);

export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    url: text("url").notNull(),
    /** Vault envelope of the signing secret — NOT a hash (see header). */
    secretHash: text("secret_hash").notNull(),
    events: jsonb("events").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    enabled: boolean("enabled").notNull().default(true),
    failureCount: integer("failure_count").notNull().default(0),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("webhook_endpoints_organization_idx").on(table.organizationId)],
);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    endpointId: uuid("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: "cascade" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull().default("pending"), // pending|delivered|failed|dead ('failed' reserved; retries stay 'pending' until dead)
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    lastError: text("last_error").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (table) => [
    index("webhook_deliveries_due_idx").on(table.status, table.nextAttemptAt, table.createdAt),
    index("webhook_deliveries_endpoint_created_idx").on(table.endpointId, table.createdAt),
  ],
);

export const previewChannels = pgTable(
  "preview_channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    agentSlug: text("agent_slug").notNull(),
    version: text("version").notNull(),
    name: text("name"),
    status: text("status").notNull().default("open"), // open | closed
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("preview_channels_organization_idx").on(table.organizationId),
    index("preview_channels_agent_idx").on(table.agentId),
  ],
);

export const previewInvites = pgTable(
  "preview_invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => previewChannels.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    /** SHA-256 hex of the bearer token; the token itself is shown once. */
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
    redeemedBy: uuid("redeemed_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("preview_invites_token_hash_unique").on(table.tokenHash),
    index("preview_invites_channel_created_idx").on(table.channelId, table.createdAt),
    index("preview_invites_redeemed_by_idx").on(table.redeemedBy),
  ],
);

export const editorialPicks = pgTable(
  "editorial_picks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    placement: text("placement").notNull().default("featured"),
    label: text("label").notNull().default("Editorial pick"),
    notes: text("notes").notNull().default(""),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("editorial_picks_agent_id_unique").on(table.agentId),
    index("editorial_picks_placement_idx").on(table.placement),
  ],
);

/**
 * Cloud session threads (CP2, ADR-0019, migration 0033): workspace-scoped
 * like installations/runs (workspace_id only — no user/owner column, so
 * membership of the workspace is the access boundary and cross-workspace
 * ids resolve to not-found). Messages cascade with their thread.
 */
export const threads = pgTable(
  "threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    // Client-side uuid for sync (C-6 v1, migration 0035, ADR-0024);
    // NULL for rows created through /v1/threads.
    clientId: text("client_id"),
    title: text("title").notNull().default(""),
    agentSlug: text("agent_slug"),
    status: text("status").notNull().default("active"), // active | archived
    ...timestamps,
  },
  (table) => [
    index("threads_workspace_updated_idx").on(table.workspaceId, table.updatedAt.desc()),
    uniqueIndex("threads_workspace_client_idx")
      .on(table.workspaceId, table.clientId)
      .where(sql`${table.clientId} IS NOT NULL`),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    // Client-side uuid for sync (C-6 v1, migration 0035, ADR-0024);
    // NULL for rows appended through /v1/threads/:id/messages.
    clientId: text("client_id"),
    role: text("role").notNull(), // user | assistant | system
    body: text("body").notNull(),
    runId: text("run_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("messages_thread_created_idx").on(table.threadId, table.createdAt),
    uniqueIndex("messages_thread_client_idx")
      .on(table.threadId, table.clientId)
      .where(sql`${table.clientId} IS NOT NULL`),
  ],
);

/**
 * Paired device installs (C-2 v1, ADR-0020 follow-on, migration 0034):
 * one row per (workspace, public-key fingerprint) — re-registering the
 * same Local Core install upserts the same row. `status` is
 * active | revoked; a revoked row stays revoked on re-register.
 * Only the public-key fingerprint, its SPKI encoding, and the
 * SHA-256 of the issued device token are stored — never any
 * private key or plaintext token (D-06, migration 0036).
 */
export const devices = pgTable(
  "devices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    name: text("name").notNull(),
    os: text("os").notNull(),
    arch: text("arch").notNull(),
    coreVersion: text("core_version"),
    publicKeyFingerprint: text("public_key_fingerprint").notNull(),
    status: text("status").notNull().default("active"), // active | revoked
    // D-06 device credentials (migration 0036): SHA-256 hex of the
    // PoP-issued device token (token itself shown once at register)
    // and the base64 DER SPKI that proved possession. NULL on legacy
    // pre-0036 rows until a valid-PoP re-register adopts both.
    tokenHash: text("token_hash"),
    publicKeySpki: text("public_key_spki"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    unique("devices_workspace_fingerprint_unique").on(table.workspaceId, table.publicKeyFingerprint),
    index("devices_workspace_created_idx").on(table.workspaceId, table.createdAt.desc()),
    uniqueIndex("devices_token_hash_idx")
      .on(table.tokenHash)
      .where(sql`${table.tokenHash} IS NOT NULL`),
  ],
);
