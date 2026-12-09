import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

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

export const publishers = pgTable("publishers", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  verified: boolean("verified").notNull().default(false),
  bio: text("bio"),
  websiteUrl: text("website_url"),
  ...timestamps,
});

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
    publishedAt: timestamp("published_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => [unique("agent_versions_agent_version_unique").on(table.agentId, table.version)],
);

export const installations = pgTable("installations", {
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
});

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

export const runs = pgTable("runs", {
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
  ...timestamps,
});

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
  kind: text("kind").notNull(),
  label: text("label").notNull(),
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
  currency: text("currency").notNull().default("USD"),
  idempotencyKey: text("idempotency_key"),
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
