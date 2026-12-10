import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import {
  index,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { AgentDetailSchema } from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  agents,
  agentVersions,
  installations,
  organizations,
  publishers,
  runs,
  runEvents,
  users,
  workspaceMembers,
} from "../db/schema.js";
import {
  assertMember,
  assertWriteRole,
  type ListingField,
} from "../catalog/devListings.js";
import { resolveActorWorkspace } from "../catalog/playground.js";
import { installAgent, joinWaitlist, InstallationError } from "../installations/service.js";
import { createGrant } from "../kernel/service.js";
import { assertRunTransition } from "../runtime/lifecycle.js";

/**
 * Developer Portal preview channels + editorial picks (D12):
 * invite-only installs of one pinned agent version, single-use
 * expiring invites, dry-run-recorded preview runs, and platform
 * editorial curation records.
 *
 * Tables are defined LOCALLY in this file (migration 0030) instead
 * of src/db/schema.ts: another agent owned schema.ts/index.ts for
 * this slice, so the coordinator folds these pgTable definitions
 * into schema.ts when wiring the routes (the SQL migration already
 * matches exactly). The Db type is drizzle over the central schema;
 * these local tables query fine through it (same pattern as the
 * D8 pricing service).
 *
 * Tenancy: every channel/invite entry point resolves org membership
 * first (assertMember -> 404 for non-members/cross-org, no
 * existence leak), writes additionally require a write role. An
 * agent belongs to an org when its publisher row carries that
 * organization (publishers.organization_id, D2).
 *
 * Channels pin ANY existing version row (draft/submitted/
 * changes_requested/published/...). Published versions install
 * through the standard installAgent path; non-published versions
 * use the local preview install below (same installation + frozen
 * grants shape), because installAgent intentionally only installs
 * published versions. Preview runs never execute tools or call a
 * model: a minimal recorder writes run events and completes with
 * cost 0, tagged source="preview" (computeRunStats already
 * excludes every non-production source from public trust stats).
 * The installations table has no channel column in this slice;
 * the channel linkage is recorded on preview_invites.redeemed_by
 * plus audit events.
 *
 * Waitlist: minting an invite also calls the existing
 * joinWaitlist (installations/service.ts) for (agentSlug, email),
 * so channel invites double as waitlist signups without a second
 * table. joinWaitlist is idempotent per (agentSlug, email).
 *
 * RLS: migration 0030 adds lax-default policies on all three
 * tables; this service deliberately does not set app.org_id — the
 * service-layer membership checks above are the boundary, as with
 * the D2 listing service.
 */

export class PreviewError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: ListingField[];
  constructor(status: number, code: string, detail: string, fields?: ListingField[]) {
    super(detail);
    this.name = "PreviewError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

/* ------------------------------ tables ------------------------------ */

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

export type PreviewChannelRow = typeof previewChannels.$inferSelect;
export type PreviewInviteRow = typeof previewInvites.$inferSelect;
export type EditorialPickRow = typeof editorialPicks.$inferSelect;

/** Invite as exposed anywhere: the token hash is never included. */
export type InviteView = Omit<PreviewInviteRow, "tokenHash">;

export function inviteView(row: PreviewInviteRow): InviteView {
  const { tokenHash: _omit, ...rest } = row;
  void _omit;
  return rest;
}

/* ------------------------------ helpers ------------------------------ */

function invalidInvite(): PreviewError {
  return new PreviewError(404, "invite_invalid", "This invite is not valid or has expired.");
}

async function requireWriteMember(db: Db, orgId: string, userId: string) {
  const member = await assertMember(db, orgId, userId);
  assertWriteRole(member);
  return member;
}

/** Agent + publisher, or 404 when missing or owned by another org. */
async function findOrgAgent(
  db: Db,
  orgId: string,
  slug: string,
): Promise<{ agent: typeof agents.$inferSelect }> {
  const rows = await db.select().from(agents).where(eq(agents.slug, slug));
  const agent = rows[0];
  if (!agent || !agent.publisherId) {
    throw new PreviewError(404, "not_found", "Agent not found.");
  }
  const pubRows = await db.select().from(publishers).where(eq(publishers.id, agent.publisherId));
  const publisher = pubRows[0];
  if (!publisher || publisher.organizationId !== orgId) {
    throw new PreviewError(404, "not_found", "Agent not found.");
  }
  return { agent };
}

async function findOrgChannel(
  db: Db,
  orgId: string,
  channelId: string,
): Promise<PreviewChannelRow> {
  const rows = await db
    .select()
    .from(previewChannels)
    .where(and(eq(previewChannels.id, channelId), eq(previewChannels.organizationId, orgId)));
  const channel = rows[0];
  if (!channel) throw new PreviewError(404, "not_found", "Preview channel not found.");
  return channel;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new PreviewError(422, "validation_failed", "A valid email address is required.", [
      { path: "email", issue: "email_invalid", message: "must be a valid email address" },
    ]);
  }
  return email;
}

function assertTtlDays(raw: number | undefined): number {
  const ttl = raw ?? 14;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 90) {
    throw new PreviewError(422, "validation_failed", "Invite TTL must be between 1 and 90 days.", [
      { path: "ttlDays", issue: "ttl_out_of_range", message: "must be between 1 and 90 days" },
    ]);
  }
  return ttl;
}

export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function assertAdmin(db: Db, actorUserId: string): Promise<void> {
  const rows = await db.select({ role: users.role }).from(users).where(eq(users.id, actorUserId));
  if (!rows[0] || rows[0].role !== "admin") {
    throw new PreviewError(403, "forbidden", "You need an admin role to manage editorial picks.");
  }
}

/* ------------------------------ channels ------------------------------ */

export interface CreateChannelInput {
  orgId: string;
  actorId: string;
  agentSlug: string;
  version: string;
  name?: string;
}

/**
 * Create a preview channel pinning one existing version (any
 * state) of an org agent. Write role required; cross-org agent
 * and unknown version are both 404.
 */
export async function createChannel(db: Db, input: CreateChannelInput): Promise<PreviewChannelRow> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const { agent } = await findOrgAgent(db, input.orgId, input.agentSlug);

  const name = input.name?.trim() ?? "";
  if (name.length > 120) {
    throw new PreviewError(422, "validation_failed", "Channel name is too long.", [
      { path: "name", issue: "name_too_long", message: "must be at most 120 characters" },
    ]);
  }

  const versionRows = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, input.version)));
  const versionRow = versionRows[0];
  if (!versionRow) throw new PreviewError(404, "not_found", "Version not found.");

  const [row] = await db
    .insert(previewChannels)
    .values({
      organizationId: input.orgId,
      agentId: agent.id,
      agentSlug: agent.slug,
      version: versionRow.version,
      name: name.length > 0 ? name : null,
      status: "open",
      createdBy: input.actorId,
    })
    .returning();
  if (!row) throw new PreviewError(500, "server_error", "Could not create the preview channel.");

  await recordAudit(db, {
    actor: input.actorId,
    action: "preview_channel.created",
    target: "preview_channel",
    inputSummary: {
      organizationId: input.orgId,
      channelId: row.id,
      agentSlug: row.agentSlug,
      version: row.version,
    },
    result: "ok",
  });
  return row;
}

/** The org's preview channels, newest first, max 100. Member required. */
export async function listChannels(
  db: Db,
  input: { orgId: string; actorId: string },
): Promise<PreviewChannelRow[]> {
  await assertMember(db, input.orgId, input.actorId);
  return db
    .select()
    .from(previewChannels)
    .where(eq(previewChannels.organizationId, input.orgId))
    .orderBy(desc(previewChannels.createdAt), desc(previewChannels.id))
    .limit(100);
}

/** Close a channel (idempotent). Write role; cross-org is 404. */
export async function closeChannel(
  db: Db,
  input: { orgId: string; actorId: string; channelId: string },
): Promise<PreviewChannelRow> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const channel = await findOrgChannel(db, input.orgId, input.channelId);
  if (channel.status === "closed") return channel;
  const [updated] = await db
    .update(previewChannels)
    .set({ status: "closed" })
    .where(eq(previewChannels.id, channel.id))
    .returning();
  const row = updated ?? channel;
  await recordAudit(db, {
    actor: input.actorId,
    action: "preview_channel.closed",
    target: "preview_channel",
    inputSummary: {
      organizationId: input.orgId,
      channelId: row.id,
      agentSlug: row.agentSlug,
      version: row.version,
    },
    result: "ok",
  });
  return row;
}

/* ------------------------------ invites ------------------------------ */

export interface CreateInviteResult {
  invite: InviteView;
  /** Plaintext bearer token, shown once; only its SHA-256 hash is stored. */
  token: string;
}

/**
 * Mint a single-use invite for an open channel. Write role. The
 * plaintext token is returned once; listInvites never exposes the
 * hash. Minting also joins the existing agent waitlist for the
 * email (joinWaitlist, idempotent).
 */
export async function createInvite(
  db: Db,
  input: { orgId: string; actorId: string; channelId: string; email: string; ttlDays?: number },
): Promise<CreateInviteResult> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const channel = await findOrgChannel(db, input.orgId, input.channelId);
  if (channel.status !== "open") {
    throw new PreviewError(409, "channel_closed", "This preview channel is closed.");
  }
  const email = normalizeEmail(input.email);
  const ttlDays = assertTtlDays(input.ttlDays);

  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
  const [row] = await db
    .insert(previewInvites)
    .values({
      channelId: channel.id,
      email,
      tokenHash: hashInviteToken(token),
      expiresAt,
    })
    .returning();
  if (!row) throw new PreviewError(500, "server_error", "Could not create the invite.");

  await joinWaitlist(db, { agentSlug: channel.agentSlug, email });

  await recordAudit(db, {
    actor: input.actorId,
    action: "preview_invite.created",
    target: "preview_invite",
    inputSummary: {
      organizationId: input.orgId,
      channelId: channel.id,
      inviteId: row.id,
      agentSlug: channel.agentSlug,
      expiresAt: expiresAt.toISOString(),
    },
    result: "ok",
  });
  return { invite: inviteView(row), token };
}

/** Invites for a channel (member), newest first. Never includes token hashes. */
export async function listInvites(
  db: Db,
  input: { orgId: string; actorId: string; channelId: string },
): Promise<InviteView[]> {
  await assertMember(db, input.orgId, input.actorId);
  const channel = await findOrgChannel(db, input.orgId, input.channelId);
  const rows = await db
    .select()
    .from(previewInvites)
    .where(eq(previewInvites.channelId, channel.id))
    .orderBy(desc(previewInvites.createdAt), desc(previewInvites.id))
    .limit(200);
  return rows.map(inviteView);
}

export interface RedeemInviteResult {
  installationId: string;
  slug: string;
  /** The version actually pinned on the installation. */
  version: string;
  channelId: string;
  inviteId: string;
}

/**
 * Install the channel's pinned version for the invitee. Unknown,
 * expired, already-redeemed tokens and closed channels are all
 * the same generic 404 invite_invalid (no existence leak, replay
 * never double-installs). The claim (redeemed_at/redeemed_by) and
 * the install land in one transaction: the conditional update
 * guards on redeemed_at IS NULL, so a concurrent replay loses.
 * Published versions go through installAgent; any other existing
 * version uses the local preview install (identical installation
 * + frozen-grant shape) because installAgent only installs
 * published versions by design.
 */
export async function redeemInvite(
  db: Db,
  input: { token: string; userId: string; actor?: string },
): Promise<RedeemInviteResult> {
  const token = input.token.trim();
  if (!token) throw invalidInvite();
  const actor = input.actor ?? input.userId;

  const found = await db
    .select()
    .from(previewInvites)
    .where(eq(previewInvites.tokenHash, hashInviteToken(token)));
  const invite = found[0];
  if (!invite || invite.redeemedAt || invite.expiresAt.getTime() <= Date.now()) {
    throw invalidInvite();
  }
  const channelRows = await db
    .select()
    .from(previewChannels)
    .where(eq(previewChannels.id, invite.channelId));
  const channel = channelRows[0];
  if (!channel || channel.status !== "open") throw invalidInvite();

  const workspaceId = await resolveActorWorkspace(db, input.userId);

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;

    const claimed = await txDb
      .update(previewInvites)
      .set({ redeemedAt: new Date(), redeemedBy: input.userId })
      .where(
        and(
          eq(previewInvites.id, invite.id),
          isNull(previewInvites.redeemedAt),
          gt(previewInvites.expiresAt, new Date()),
        ),
      )
      .returning({ id: previewInvites.id });
    if (!claimed[0]) throw invalidInvite();

    const freshChannels = await txDb
      .select()
      .from(previewChannels)
      .where(eq(previewChannels.id, channel.id));
    const freshChannel = freshChannels[0];
    if (!freshChannel || freshChannel.status !== "open") throw invalidInvite();

    const agentRows = await txDb.select().from(agents).where(eq(agents.id, freshChannel.agentId));
    const agent = agentRows[0];
    if (!agent || agent.suspended) throw invalidInvite();
    const versionRows = await txDb
      .select()
      .from(agentVersions)
      .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, freshChannel.version)));
    const versionRow = versionRows[0];
    if (!versionRow) throw invalidInvite();

    const existingRows = await txDb
      .select()
      .from(installations)
      .where(and(eq(installations.workspaceId, workspaceId), eq(installations.agentId, agent.id)));
    let installationId = existingRows[0]?.id;
    let pinnedVersion = freshChannel.version;

    if (!installationId) {
      if (versionRow.state === "published") {
        const installed = await installAgent(txDb, {
          workspaceId,
          actor,
          agentSlug: freshChannel.agentSlug,
          version: freshChannel.version,
        }).catch((err: unknown) => {
          if (err instanceof InstallationError && err.code === "not_found") throw invalidInvite();
          throw err;
        });
        installationId = installed.installation.id;
      } else {
        const parsed = AgentDetailSchema.safeParse(versionRow.manifest);
        if (!parsed.success) {
          throw new PreviewError(500, "server_error", "Stored listing is invalid.");
        }
        const [row] = await txDb
          .insert(installations)
          .values({
            workspaceId,
            agentId: agent.id,
            versionId: versionRow.id,
            state: "active",
            approvalMode: parsed.data.defaultApprovalMode ?? "ask_risky",
          })
          .returning({ id: installations.id });
        if (!row) throw new PreviewError(500, "server_error", "Could not install the preview version.");
        installationId = row.id;
        for (const perm of parsed.data.permissions) {
          await createGrant(txDb, {
            workspaceId,
            actor,
            installationId,
            agentSlug: freshChannel.agentSlug,
            scope: perm.scope,
            resourcePattern: perm.resourcePattern,
            risk: perm.risk,
            frozen: true,
          });
        }
        await recordAudit(txDb, {
          workspaceId,
          actor,
          action: "installation.created",
          target: "installation",
          inputSummary: {
            agentSlug: freshChannel.agentSlug,
            version: versionRow.version,
            preview: true,
            channelId: freshChannel.id,
          },
          result: "ok",
        });
      }
    } else if (existingRows[0]?.versionId) {
      const pinnedRows = await txDb
        .select({ version: agentVersions.version })
        .from(agentVersions)
        .where(eq(agentVersions.id, existingRows[0].versionId));
      pinnedVersion = pinnedRows[0]?.version ?? pinnedVersion;
    }

    await recordAudit(txDb, {
      workspaceId,
      actor,
      action: "preview_invite.redeemed",
      target: "preview_invite",
      inputSummary: {
        organizationId: freshChannel.organizationId,
        channelId: freshChannel.id,
        inviteId: invite.id,
        agentSlug: freshChannel.agentSlug,
        version: pinnedVersion,
        installationId,
      },
      result: "ok",
    });

    return {
      installationId: installationId as string,
      slug: freshChannel.agentSlug,
      version: pinnedVersion,
      channelId: freshChannel.id,
      inviteId: invite.id,
    };
  });
}

/* ------------------------------ preview runs ------------------------------ */

type RunRow = typeof runs.$inferSelect;

async function appendEvent(db: Db, runId: string, event: Record<string, unknown>): Promise<void> {
  const existing = await db
    .select({ seq: runEvents.seq })
    .from(runEvents)
    .where(eq(runEvents.runId, runId))
    .orderBy(desc(runEvents.seq))
    .limit(1);
  const seq = (existing[0]?.seq ?? 0) + 1;
  await db.insert(runEvents).values({
    runId,
    seq,
    type: String(event["type"]),
    payload: event,
  });
}

async function transitionRun(
  db: Db,
  run: { id: string; status: string },
  to: string,
  patch: Partial<typeof runs.$inferInsert> = {},
): Promise<RunRow> {
  assertRunTransition(run.status, to);
  const [updated] = await db
    .update(runs)
    .set({ status: to as typeof runs.$inferInsert.status, ...patch, updatedAt: new Date() })
    .where(eq(runs.id, run.id))
    .returning();
  if (!updated) throw new Error("run update returned nothing");
  return updated;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export interface PreviewRunSummary {
  id: string;
  runId: string;
  agentSlug: string;
  version: string;
  channelId: string | null;
  task: string;
  status: string;
  source: string;
  organizationId: string | null;
  costMinor: number;
  preview: true;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

function toPreviewRunSummary(row: RunRow): PreviewRunSummary {
  const input = asRecord(row.input);
  return {
    id: row.id,
    runId: row.id,
    agentSlug: typeof input["agentSlug"] === "string" ? input["agentSlug"] : "",
    version: typeof input["version"] === "string" ? input["version"] : "",
    channelId: typeof input["channelId"] === "string" ? input["channelId"] : null,
    task: row.task,
    status: row.status,
    source: row.source,
    organizationId: row.organizationId,
    costMinor: Number(row.costMinor),
    preview: true,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
  };
}

/**
 * Record a dry-run preview execution for an agent the user was
 * invited to. Requires a redeemed invite (preview_invites
 * redeemed_by = userId) whose channel pins this slug — optionally
 * narrowed to one token. The run is recorded only (no tools, no
 * model calls), tagged source="preview" with the channel's
 * organization, so public stats exclude it. Task is capped at
 * 2000 characters.
 */
export async function runPreview(
  db: Db,
  input: { userId: string; token?: string; slug: string; task: string },
): Promise<{ run: PreviewRunSummary; output: unknown }> {
  const task = input.task.trim();
  if (task.length < 1 || task.length > 2000) {
    throw new PreviewError(422, "validation_failed", "Task must be 1..2000 characters.", [
      { path: "task", issue: "task_out_of_range", message: "must be 1..2000 characters" },
    ]);
  }
  const slug = input.slug.trim();
  if (!slug) {
    throw new PreviewError(422, "validation_failed", "Agent slug is required.", [
      { path: "slug", issue: "slug_required", message: "must not be empty" },
    ]);
  }

  let invite: PreviewInviteRow | null = null;
  if (input.token) {
    const rows = await db
      .select()
      .from(previewInvites)
      .where(eq(previewInvites.tokenHash, hashInviteToken(input.token.trim())));
    const byToken = rows[0];
    if (!byToken || byToken.redeemedBy !== input.userId || !byToken.redeemedAt) {
      throw new PreviewError(404, "not_found", "No preview invite for this agent.");
    }
    invite = byToken;
  } else {
    const rows = await db
      .select()
      .from(previewInvites)
      .where(eq(previewInvites.redeemedBy, input.userId))
      .orderBy(desc(previewInvites.redeemedAt))
      .limit(50);
    for (const candidate of rows) {
      if (!candidate.redeemedAt) continue;
      const channelRows = await db
        .select()
        .from(previewChannels)
        .where(eq(previewChannels.id, candidate.channelId));
      if (channelRows[0]?.agentSlug === slug) {
        invite = candidate;
        break;
      }
    }
    if (!invite) {
      throw new PreviewError(404, "not_found", "No preview invite for this agent.");
    }
  }

  const channelRows = await db
    .select()
    .from(previewChannels)
    .where(eq(previewChannels.id, invite.channelId));
  const channel = channelRows[0];
  if (!channel || channel.agentSlug !== slug) {
    throw new PreviewError(404, "not_found", "No preview invite for this agent.");
  }

  const workspaceId = await resolveActorWorkspace(db, input.userId);
  const agentRows = await db.select().from(agents).where(eq(agents.slug, slug));
  const agent = agentRows[0];
  if (!agent) throw new PreviewError(404, "not_found", "Agent not found.");
  const versionRows = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, channel.version)));
  const versionRow = versionRows[0];
  if (!versionRow) throw new PreviewError(404, "not_found", "Version not found.");

  const instRows = await db
    .select({ id: installations.id })
    .from(installations)
    .where(and(eq(installations.workspaceId, workspaceId), eq(installations.agentId, agent.id)));
  const installationId = instRows[0]?.id ?? null;

  const [inserted] = await db
    .insert(runs)
    .values({
      workspaceId,
      installationId,
      agentId: agent.id,
      task,
      status: "queued",
      source: "preview",
      organizationId: channel.organizationId,
      input: {
        agentSlug: slug,
        version: versionRow.version,
        task,
        preview: true,
        previewUserId: input.userId,
        channelId: channel.id,
      },
    })
    .returning();
  if (!inserted) throw new PreviewError(500, "server_error", "Could not create the preview run.");

  const startedAt = new Date();
  let run: RunRow = inserted;
  const taskEcho = task.slice(0, 500);
  await appendEvent(db, run.id, {
    type: "run.created",
    runId: run.id,
    at: Date.now(),
    agentSlug: slug,
    task: taskEcho,
    preview: true,
  });
  run = await transitionRun(db, run, "starting", { startedAt });
  run = await transitionRun(db, run, "running");
  await appendEvent(db, run.id, {
    type: "step.started",
    runId: run.id,
    at: Date.now(),
    stepId: "plan",
    title: "Plan the task",
    icon: "list",
  });
  const outputText = `Preview dry-run recorded for ${slug} ${versionRow.version} (channel ${channel.id}). No tools were executed and no model was called.`;
  await appendEvent(db, run.id, {
    type: "output.delta",
    runId: run.id,
    at: Date.now(),
    text: outputText,
  });
  run = await transitionRun(db, run, "completed", {
    finishedAt: new Date(),
    costMinor: 0,
    output: {
      text: outputText,
      providerKind: "preview-recorder",
      toolExecuted: false,
      mode: "dry-run",
      preview: true,
      trace: [{ kind: "plan", ref: "plan" }],
    },
  });
  await appendEvent(db, run.id, {
    type: "run.completed",
    runId: run.id,
    at: Date.now(),
    totalCostMinor: 0,
    durationMs: Math.max(0, Date.now() - startedAt.getTime()),
    preview: true,
  });

  await recordAudit(db, {
    workspaceId,
    actor: input.userId,
    action: "preview.run_recorded",
    target: "run",
    inputSummary: {
      organizationId: channel.organizationId,
      channelId: channel.id,
      agentSlug: slug,
      version: versionRow.version,
      runId: run.id,
    },
    result: "ok",
  });

  return { run: toPreviewRunSummary(run), output: run.output ?? null };
}

/** The caller's own preview runs (newest workspace memberships), newest first. */
export async function listPreviewRuns(
  db: Db,
  input: { userId: string },
): Promise<PreviewRunSummary[]> {
  const memberships = await db
    .select({ workspaceId: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.userId, input.userId));
  const workspaceIds = memberships.map((m) => m.workspaceId);
  if (workspaceIds.length === 0) return [];
  const rows = await db
    .select()
    .from(runs)
    .where(and(inArray(runs.workspaceId, workspaceIds), eq(runs.source, "preview")))
    .orderBy(desc(runs.createdAt))
    .limit(100);
  return rows
    .filter((r) => asRecord(r.input)["previewUserId"] === input.userId)
    .map(toPreviewRunSummary)
    .slice(0, 50);
}

/* ------------------------------ editorial ------------------------------ */

export interface SetEditorialPickInput {
  actorUserId: string;
  agentSlug: string;
  placement?: string;
  label?: string;
  notes?: string;
}

/**
 * Set (upsert) the editorial pick for an agent. Requires
 * users.role="admin" (asserted here from the DB row, never from a
 * client claim). One pick per agent (UNIQUE agent_id).
 */
export async function setEditorialPick(
  db: Db,
  input: SetEditorialPickInput,
): Promise<EditorialPickRow> {
  await assertAdmin(db, input.actorUserId);
  const agentRows = await db.select().from(agents).where(eq(agents.slug, input.agentSlug));
  const agent = agentRows[0];
  if (!agent) throw new PreviewError(404, "not_found", "Agent not found.");

  const placement = (input.placement ?? "featured").trim() || "featured";
  const label = (input.label ?? "Editorial pick").trim() || "Editorial pick";
  const notes = input.notes ?? "";
  if (placement.length > 64) {
    throw new PreviewError(422, "validation_failed", "Placement is too long.", [
      { path: "placement", issue: "placement_too_long", message: "must be at most 64 characters" },
    ]);
  }
  if (label.length > 120) {
    throw new PreviewError(422, "validation_failed", "Label is too long.", [
      { path: "label", issue: "label_too_long", message: "must be at most 120 characters" },
    ]);
  }
  if (notes.length > 2000) {
    throw new PreviewError(422, "validation_failed", "Notes are too long.", [
      { path: "notes", issue: "notes_too_long", message: "must be at most 2000 characters" },
    ]);
  }

  const [row] = await db
    .insert(editorialPicks)
    .values({
      agentId: agent.id,
      placement,
      label,
      notes,
      createdBy: input.actorUserId,
    })
    .onConflictDoUpdate({
      target: editorialPicks.agentId,
      set: { placement, label, notes, createdBy: input.actorUserId, updatedAt: new Date() },
    })
    .returning();
  if (!row) throw new PreviewError(500, "server_error", "Could not save the editorial pick.");

  await recordAudit(db, {
    actor: input.actorUserId,
    action: "editorial_pick.set",
    target: "editorial_pick",
    inputSummary: { agentSlug: input.agentSlug, agentId: agent.id, placement, label },
    result: "ok",
  });
  return row;
}

/** Clear an agent's editorial pick (admin, idempotent). */
export async function clearEditorialPick(
  db: Db,
  input: { actorUserId: string; agentSlug: string },
): Promise<{ cleared: boolean }> {
  await assertAdmin(db, input.actorUserId);
  const agentRows = await db.select().from(agents).where(eq(agents.slug, input.agentSlug));
  const agent = agentRows[0];
  if (!agent) throw new PreviewError(404, "not_found", "Agent not found.");
  const deleted = await db
    .delete(editorialPicks)
    .where(eq(editorialPicks.agentId, agent.id))
    .returning({ id: editorialPicks.id });
  await recordAudit(db, {
    actor: input.actorUserId,
    action: "editorial_pick.cleared",
    target: "editorial_pick",
    inputSummary: { agentSlug: input.agentSlug, agentId: agent.id },
    result: "ok",
  });
  return { cleared: deleted.length > 0 };
}

/** The editorial pick for an agent id, or null when none is set. */
export async function getEditorialPick(db: Db, agentId: string): Promise<EditorialPickRow | null> {
  const rows = await db.select().from(editorialPicks).where(eq(editorialPicks.agentId, agentId));
  return rows[0] ?? null;
}

/**
 * Public editorial surfacing helper: { placement, label } for a
 * slug, or null. Used by the catalog detail wiring; never exposes
 * notes or creator.
 */
export async function editorialForAgent(
  db: Db,
  agentSlug: string,
): Promise<{ placement: string; label: string } | null> {
  const agentRows = await db
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.slug, agentSlug));
  const agent = agentRows[0];
  if (!agent) return null;
  const pick = await getEditorialPick(db, agent.id);
  return pick ? { placement: pick.placement, label: pick.label } : null;
}
