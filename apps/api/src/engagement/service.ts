import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, isNull, lte, or, sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.js";
import {
  agents,
  notifications,
  organizations,
  publishers,
  reports,
  reviewResponses,
  reviews,
  runEvents,
  runShares,
  runs,
  supportMessages,
  supportThreads,
  webhookDeliveries,
  webhookEndpoints,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";

export {
  reports,
  reviewResponses,
  runShares,
  supportMessages,
  supportThreads,
  webhookDeliveries,
  webhookEndpoints,
};
import { recordAudit } from "../audit.js";
import { requireMember } from "../auth.js";
import { assertMember, assertWriteRole } from "../catalog/devListings.js";
import { resolveActorWorkspace } from "../catalog/playground.js";
import {
  SsrfError,
  assertPublicHttpsUrl,
  fetchPinned,
  type Resolver,
} from "../gateway/egress.js";
import { redactSecrets } from "../gateway/redact.js";
import { decryptSecret, encryptSecret } from "../gateway/vault.js";

/**
 * Engagement service (D11, migration 0029 — tables in db/schema.ts,
 * folded in D13 from the former local definitions here; re-exported
 * above so existing callers keep working).
 *
 * Surfaces: consumer agent reports + reviewer triage, publisher
 * responses to consumer reviews, consumer<->publisher support
 * threads, consent-based run sharing (secret-redacted public view),
 * and outbound publisher webhooks (signed, SSRF-checked at save AND
 * send time, capped exponential-backoff retries, auto-disable after
 * sustained failure).
 *
 * Tenancy: every org-scoped read/write resolves membership first.
 * Non-members and cross-org ids surface as 404 (no existence leak);
 * authenticated members without a write role get 403. The RLS
 * policies in migration 0029 are lax-by-default defence in depth;
 * these service checks are the boundary.
 *
 * Webhook signing scheme (receiver contract):
 *   - At creation the caller receives a random 32-byte base64url
 *     `secret` exactly once. The server stores only a vault envelope
 *     (gateway/vault.ts encryptSecret, AES-256-GCM under the KEK) of
 *     that secret in webhook_endpoints.secret_hash — the column name
 *     is retained from the build spec and was kept verbatim in the
 *     D13 schema fold-in (a rename would need its own migration).
 *   - Each delivery POSTs JSON {event_type, data, delivery_id} with
 *     header `X-AgentStore-Signature: sha256=<hex>` where the HMAC
 *     key is the secret string's UTF-8 bytes and the message is the
 *     exact raw request body. Receivers verify with
 *     verifyWebhookSignature below (or any HMAC-SHA256 library) and
 *     dedupe on delivery_id — delivery is at-least-once.
 *   - If VAULT_MASTER_KEY is unset outside production the vault dev
 *     fallback key is used (labelled in gateway/vault.ts); in
 *     production the vault fails closed and deliveries fail as
 *     attempts rather than signing with a known key.
 */

export class EngagementError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: Array<{ path: string; issue?: string; message: string }>;
  constructor(
    status: number,
    code: string,
    detail: string,
    fields?: Array<{ path: string; issue?: string; message: string }>,
  ) {
    super(detail);
    this.name = "EngagementError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

type ResponseRow = typeof reviewResponses.$inferSelect;
type ThreadRow = typeof supportThreads.$inferSelect;
type MessageRow = typeof supportMessages.$inferSelect;
type EndpointRow = typeof webhookEndpoints.$inferSelect;
type DeliveryRow = typeof webhookDeliveries.$inferSelect;

/* ------------------------------ helpers ------------------------------ */

// Mirror of the manifest validator's plain-text policy
// (catalog/validate.ts MARKUP_RE / JS_URL_RE / HANDLER_RE, which are
// not exported there).
const MARKUP_RE = /<\s*\/?(script|iframe|img|svg|a|div|span|html|body|style)\b/i;
const JS_URL_RE = /javascript\s*:|data\s*:\s*text\/html/i;
const HANDLER_RE = /\bon[a-z]+\s*=/i;

export function containsForbiddenMarkup(text: string): boolean {
  return MARKUP_RE.test(text) || JS_URL_RE.test(text) || HANDLER_RE.test(text);
}

function assertPlainText(
  value: string,
  field: string,
  max: number,
  label: string,
): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new EngagementError(422, "validation_failed", `${label} is required.`, [
      { path: field, issue: "required", message: `${label} is required.` },
    ]);
  }
  if (trimmed.length > max) {
    throw new EngagementError(422, "validation_failed", `${label} must be at most ${max} characters.`, [
      { path: field, issue: "text_too_long", message: `${label} must be at most ${max} characters.` },
    ]);
  }
  if (containsForbiddenMarkup(trimmed)) {
    throw new EngagementError(
      422,
      "validation_failed",
      "Text is plain text only — markup and script URLs are not allowed.",
      [{ path: field, issue: "markup_detected", message: "Markup is not allowed in plain-text fields." }],
    );
  }
  return trimmed;
}

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ""}` : String(err);
  return msg.includes("23505") || msg.includes("unique");
}

const iso = (d: Date | string): string => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

async function requireWriteMember(db: Db, orgId: string, actorId: string): Promise<void> {
  const member = await assertMember(db, orgId, actorId);
  assertWriteRole(member);
}

async function agentOrgId(db: Db, agent: { publisherId: string | null }): Promise<string | null> {
  if (!agent.publisherId) return null;
  const rows = await db
    .select({ organizationId: publishers.organizationId })
    .from(publishers)
    .where(eq(publishers.id, agent.publisherId));
  return rows[0]?.organizationId ?? null;
}

/* ------------------------------- reports ------------------------------ */

export const REPORT_STATUSES = ["open", "triaged", "resolved", "dismissed"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** Default review window for a new report (REPORT_DUE_DAYS overrides). */
export const REPORT_DUE_DAYS_DEFAULT = 7;

function reportDueDays(): number {
  const raw = Number.parseInt(process.env.REPORT_DUE_DAYS ?? "", 10);
  return Number.isInteger(raw) && raw > 0 ? raw : REPORT_DUE_DAYS_DEFAULT;
}

/**
 * Local extended view of `reports` (D13 follow-up, migration 0032).
 * The canonical definition lives in db/schema.ts and is not edited in
 * this workstream, so the deadline columns (due_at,
 * reporter_workspace_id) are declared here against the same table and
 * used by the reports functions below; every other reports caller
 * keeps using the schema.ts definition.
 */
const reportsDeadline = pgTable(
  "reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: uuid("agent_id").notNull(),
    version: text("version"),
    reporterUserId: uuid("reporter_user_id").notNull(),
    reason: text("reason").notNull(),
    details: text("details").notNull().default(""),
    status: text("status").notNull().default("open"),
    dueAt: timestamp("due_at", { withTimezone: true }),
    reporterWorkspaceId: text("reporter_workspace_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("reports_status_created_idx").on(table.status, table.createdAt),
    index("reports_agent_created_idx").on(table.agentId, table.createdAt),
    index("reports_status_due_idx").on(table.status, table.dueAt),
  ],
);

type ReportDeadlineRow = typeof reportsDeadline.$inferSelect;

export interface ReportView {
  id: string;
  agentId: string;
  agentSlug: string | null;
  version: string | null;
  reporterUserId: string;
  reporterWorkspaceId: string | null;
  reason: string;
  details: string;
  status: string;
  dueAt: string | null;
  /** Computed: status is open|triaged and dueAt is in the past. */
  overdue: boolean;
  createdAt: string;
  updatedAt: string;
}

function isReportOverdue(
  row: Pick<ReportDeadlineRow, "status" | "dueAt">,
  now: Date = new Date(),
): boolean {
  return (
    (row.status === "open" || row.status === "triaged") &&
    row.dueAt !== null &&
    row.dueAt.getTime() < now.getTime()
  );
}

function reportView(
  row: ReportDeadlineRow,
  agentSlug: string | null,
  now: Date = new Date(),
): ReportView {
  return {
    id: row.id,
    agentId: row.agentId,
    agentSlug,
    version: row.version,
    reporterUserId: row.reporterUserId,
    reporterWorkspaceId: row.reporterWorkspaceId,
    reason: row.reason,
    details: row.details,
    status: row.status,
    dueAt: row.dueAt ? iso(row.dueAt) : null,
    overdue: isReportOverdue(row, now),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

/**
 * Reporter's newest workspace, mirroring playground's
 * resolveActorWorkspace (memberships joined to workspaces, newest
 * workspace first) but returning null instead of throwing when the
 * reporter has no workspace — a report can still be filed; it simply
 * has no workspace to route a completion receipt to.
 */
async function resolveReporterWorkspaceId(db: Db, userId: string): Promise<string | null> {
  const rows = await db
    .select({ workspaceId: workspaces.id })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(desc(workspaces.createdAt))
    .limit(1);
  return rows[0]?.workspaceId ?? null;
}

export async function submitReport(
  db: Db,
  input: { userId: string; slug: string; reason: string; details?: string; version?: string | null },
): Promise<ReportView> {
  const reason = assertPlainText(input.reason, "reason", 500, "A reason");
  const detailsRaw = input.details ?? "";
  if (detailsRaw.length > 4000) {
    throw new EngagementError(422, "validation_failed", "Details must be at most 4000 characters.", [
      { path: "details", issue: "text_too_long", message: "Details must be at most 4000 characters." },
    ]);
  }
  const details = detailsRaw.trim();
  if (details && containsForbiddenMarkup(details)) {
    throw new EngagementError(
      422,
      "validation_failed",
      "Text is plain text only — markup and script URLs are not allowed.",
      [{ path: "details", issue: "markup_detected", message: "Markup is not allowed in plain-text fields." }],
    );
  }
  const version = input.version?.trim() ? input.version.trim() : null;
  if (version && version.length > 64) {
    throw new EngagementError(422, "validation_failed", "Version must be at most 64 characters.", [
      { path: "version", issue: "text_too_long", message: "Version must be at most 64 characters." },
    ]);
  }
  const agentRows = await db
    .select({ id: agents.id, slug: agents.slug })
    .from(agents)
    .where(eq(agents.slug, input.slug));
  const agent = agentRows[0];
  if (!agent) throw new EngagementError(404, "not_found", "Agent not found.");
  const now = new Date();
  const dueAt = new Date(now.getTime() + reportDueDays() * 24 * 60 * 60 * 1000);
  const reporterWorkspaceId = await resolveReporterWorkspaceId(db, input.userId);
  const [row] = await db
    .insert(reportsDeadline)
    .values({
      agentId: agent.id,
      version,
      reporterUserId: input.userId,
      reporterWorkspaceId,
      reason,
      details,
      status: "open",
      dueAt,
    })
    .returning();
  if (!row) throw new EngagementError(500, "server_error", "Could not submit the report.");
  await recordAudit(db, {
    actor: input.userId,
    action: "report.submitted",
    target: "agent",
    inputSummary: {
      agentId: agent.id,
      agentSlug: agent.slug,
      version,
      dueAt: iso(dueAt),
      reporterWorkspaceId,
    },
    result: "ok",
  });
  return reportView(row, agent.slug, now);
}

export async function listReportsForReviewer(
  db: Db,
  opts: { status?: string; limit?: number } = {},
): Promise<ReportView[]> {
  if (opts.status !== undefined && !(REPORT_STATUSES as readonly string[]).includes(opts.status)) {
    throw new EngagementError(422, "validation_failed", "Unknown report status.", [
      { path: "status", issue: "invalid_status", message: `Status must be one of: ${REPORT_STATUSES.join(", ")}.` },
    ]);
  }
  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const now = new Date();
  const rows = await db
    .select({ report: reportsDeadline, agentSlug: agents.slug })
    .from(reportsDeadline)
    .innerJoin(agents, eq(reportsDeadline.agentId, agents.id))
    .where(opts.status ? eq(reportsDeadline.status, opts.status) : undefined)
    .orderBy(desc(reportsDeadline.createdAt))
    .limit(limit);
  return rows.map((r) => reportView(r.report, r.agentSlug, now));
}

/**
 * Resolution context supplied by the route layer (D13 follow-up):
 * `credentialId` is the WebAuthn credential verified for this
 * mutation (audit only, never a secret); `now` is an injectable
 * clock for the deadline comparison. Deadline outcome itself is
 * always computed here from the stored dueAt, never caller-supplied.
 */
export interface ReportResolvedContext {
  credentialId?: string;
  now?: Date;
}

export async function setReportStatus(
  db: Db,
  input: {
    actorId: string;
    reportId: string;
    status: string;
    resolvedContext?: ReportResolvedContext;
  },
): Promise<ReportView> {
  if (!(REPORT_STATUSES as readonly string[]).includes(input.status)) {
    throw new EngagementError(422, "validation_failed", "Unknown report status.", [
      { path: "status", issue: "invalid_status", message: `Status must be one of: ${REPORT_STATUSES.join(", ")}.` },
    ]);
  }
  const existingRows = await db
    .select()
    .from(reportsDeadline)
    .where(eq(reportsDeadline.id, input.reportId));
  const existing = existingRows[0];
  if (!existing) throw new EngagementError(404, "not_found", "Report not found.");
  const now = input.resolvedContext?.now ?? new Date();
  const [updated] = await db
    .update(reportsDeadline)
    .set({ status: input.status, updatedAt: now })
    .where(eq(reportsDeadline.id, input.reportId))
    .returning();
  if (!updated) throw new EngagementError(404, "not_found", "Report not found.");

  // Completion receipt: only on an actual transition INTO a terminal
  // status, so re-PATCHing the same terminal status stays idempotent
  // (no duplicate notification). The notifications table has no
  // `kind` column (workspace_id/user_id/title/body/run_id/read_at),
  // so the receipt kind is carried by the plain title/body text.
  const isTerminal = input.status === "resolved" || input.status === "dismissed";
  const isTransition = existing.status !== input.status;
  if (isTerminal && isTransition) {
    const receiptWorkspaceId =
      existing.reporterWorkspaceId ??
      (await resolveReporterWorkspaceId(db, existing.reporterUserId));
    const text =
      input.status === "resolved"
        ? "Your report was resolved."
        : "Your report was dismissed.";
    if (receiptWorkspaceId) {
      await db.insert(notifications).values({
        workspaceId: receiptWorkspaceId,
        userId: existing.reporterUserId,
        title: text,
        body: text,
      });
    }
    await recordAudit(db, {
      workspaceId: receiptWorkspaceId,
      actor: input.actorId,
      action: input.status === "resolved" ? "report.resolved" : "report.dismissed",
      target: "report",
      inputSummary: {
        reportId: updated.id,
        status: input.status,
        dueAt: updated.dueAt ? iso(updated.dueAt) : null,
        metDeadline: updated.dueAt ? now.getTime() <= updated.dueAt.getTime() : false,
        receiptWorkspaceId,
        ...(input.resolvedContext?.credentialId
          ? { credentialId: input.resolvedContext.credentialId }
          : {}),
      },
      result: "ok",
    });
  } else {
    await recordAudit(db, {
      actor: input.actorId,
      action: "report.status_changed",
      target: "report",
      inputSummary: {
        reportId: updated.id,
        status: input.status,
        dueAt: updated.dueAt ? iso(updated.dueAt) : null,
      },
      result: "ok",
    });
  }
  const slugRows = await db
    .select({ slug: agents.slug })
    .from(agents)
    .where(eq(agents.id, updated.agentId));
  return reportView(updated, slugRows[0]?.slug ?? null, now);
}

/* --------------------------- review responses --------------------------- */

export interface ReviewResponseView {
  id: string;
  reviewId: string;
  organizationId: string;
  authorUserId: string;
  body: string;
  createdAt: string;
}

function responseView(row: ResponseRow): ReviewResponseView {
  return {
    id: row.id,
    reviewId: row.reviewId,
    organizationId: row.organizationId,
    authorUserId: row.authorUserId,
    body: row.body,
    createdAt: iso(row.createdAt),
  };
}

/**
 * One publisher response per consumer review, attributed to the
 * responding organization. `orgId` is optional: when given it must
 * equal the review's agent publisher organization (404 otherwise);
 * when omitted the organization is derived from the review and the
 * caller must hold a write role in it. Also syncs the legacy
 * reviews.publisher_response column so the storefront contract
 * (reviews/service.ts) shows the response.
 */
export async function respondToReview(
  db: Db,
  input: { orgId?: string; actorId: string; reviewId: string; body: string },
): Promise<ReviewResponseView> {
  const rows = await db
    .select({
      reviewId: reviews.id,
      publisherOrgId: publishers.organizationId,
    })
    .from(reviews)
    .innerJoin(agents, eq(reviews.agentId, agents.id))
    .leftJoin(publishers, eq(agents.publisherId, publishers.id))
    .where(eq(reviews.id, input.reviewId));
  const found = rows[0];
  if (!found || !found.publisherOrgId) {
    throw new EngagementError(404, "not_found", "Review not found.");
  }
  if (input.orgId && input.orgId !== found.publisherOrgId) {
    throw new EngagementError(404, "not_found", "Review not found.");
  }
  const orgId = found.publisherOrgId;
  await requireWriteMember(db, orgId, input.actorId);
  const body = assertPlainText(input.body, "body", 2000, "A response");

  const existing = await db
    .select({ id: reviewResponses.id })
    .from(reviewResponses)
    .where(eq(reviewResponses.reviewId, input.reviewId));
  if (existing[0]) {
    throw new EngagementError(409, "response_exists", "This review already has a publisher response.");
  }
  let row: ResponseRow | undefined;
  try {
    [row] = await db
      .insert(reviewResponses)
      .values({
        reviewId: input.reviewId,
        organizationId: orgId,
        authorUserId: input.actorId,
        body,
      })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new EngagementError(409, "response_exists", "This review already has a publisher response.");
    }
    throw err;
  }
  if (!row) throw new EngagementError(500, "server_error", "Could not save the response.");
  await db
    .update(reviews)
    .set({ publisherResponse: body, updatedAt: new Date() })
    .where(eq(reviews.id, input.reviewId));
  await recordAudit(db, {
    actor: input.actorId,
    action: "review.response_created",
    target: "review",
    inputSummary: { reviewId: input.reviewId, organizationId: orgId },
    result: "ok",
  });
  return responseView(row);
}

/* ------------------------------ support ------------------------------ */

export interface SupportThreadView {
  id: string;
  organizationId: string;
  agentId: string | null;
  agentSlug: string | null;
  consumerWorkspaceId: string;
  subject: string;
  status: string;
  createdAt: string;
}

export interface SupportMessageView {
  id: string;
  threadId: string;
  authorKind: string;
  authorId: string;
  body: string;
  createdAt: string;
}

function threadView(row: ThreadRow, agentSlug: string | null): SupportThreadView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    agentId: row.agentId,
    agentSlug,
    consumerWorkspaceId: row.consumerWorkspaceId,
    subject: row.subject,
    status: row.status,
    createdAt: iso(row.createdAt),
  };
}

function messageView(row: MessageRow): SupportMessageView {
  return {
    id: row.id,
    threadId: row.threadId,
    authorKind: row.authorKind,
    authorId: row.authorId,
    body: row.body,
    createdAt: iso(row.createdAt),
  };
}

async function loadThreadSlug(db: Db, agentId: string | null): Promise<string | null> {
  if (!agentId) return null;
  const rows = await db.select({ slug: agents.slug }).from(agents).where(eq(agents.id, agentId));
  return rows[0]?.slug ?? null;
}

export async function createSupportThread(
  db: Db,
  input: { userId: string; agentSlug: string; subject: string },
): Promise<SupportThreadView> {
  const subject = assertPlainText(input.subject, "subject", 200, "A subject");
  const workspaceId = await resolveActorWorkspace(db, input.userId);
  const agentRows = await db
    .select({ id: agents.id, slug: agents.slug, publisherId: agents.publisherId })
    .from(agents)
    .where(eq(agents.slug, input.agentSlug));
  const agent = agentRows[0];
  if (!agent) throw new EngagementError(404, "not_found", "Agent not found.");
  const orgId = await agentOrgId(db, agent);
  if (!orgId) {
    // No publisher organization to scope the inbox to: same generic
    // 404 as a missing agent (no existence/state leak).
    throw new EngagementError(404, "not_found", "Agent not found.");
  }
  const [row] = await db
    .insert(supportThreads)
    .values({
      organizationId: orgId,
      agentId: agent.id,
      consumerWorkspaceId: workspaceId,
      subject,
      status: "open",
    })
    .returning();
  if (!row) throw new EngagementError(500, "server_error", "Could not create the support thread.");
  await recordAudit(db, {
    workspaceId,
    actor: input.userId,
    action: "support.thread_created",
    target: "support_thread",
    inputSummary: { threadId: row.id, organizationId: orgId, agentId: agent.id },
    result: "ok",
  });
  return threadView(row, agent.slug);
}

async function loadConsumerThread(db: Db, userId: string, threadId: string): Promise<ThreadRow> {
  const rows = await db.select().from(supportThreads).where(eq(supportThreads.id, threadId));
  const thread = rows[0];
  if (!thread) throw new EngagementError(404, "not_found", "Thread not found.");
  const role = await requireMember(db, thread.consumerWorkspaceId, userId);
  if (!role) throw new EngagementError(404, "not_found", "Thread not found.");
  return thread;
}

async function loadOrgThread(db: Db, orgId: string, threadId: string): Promise<ThreadRow> {
  const rows = await db
    .select()
    .from(supportThreads)
    .where(and(eq(supportThreads.id, threadId), eq(supportThreads.organizationId, orgId)));
  const thread = rows[0];
  if (!thread) throw new EngagementError(404, "not_found", "Thread not found.");
  return thread;
}

async function insertMessage(
  db: Db,
  thread: ThreadRow,
  input: { authorKind: "consumer" | "publisher"; authorId: string; body: string },
): Promise<SupportMessageView> {
  const body = assertPlainText(input.body, "body", 4000, "A message");
  const [row] = await db
    .insert(supportMessages)
    .values({ threadId: thread.id, authorKind: input.authorKind, authorId: input.authorId, body })
    .returning();
  if (!row) throw new EngagementError(500, "server_error", "Could not post the message.");
  await recordAudit(db, {
    workspaceId: thread.consumerWorkspaceId,
    actor: input.authorId,
    action: "support.message_posted",
    target: "support_thread",
    inputSummary: { threadId: thread.id, organizationId: thread.organizationId, authorKind: input.authorKind },
    result: "ok",
  });
  return messageView(row);
}

export async function postConsumerMessage(
  db: Db,
  input: { userId: string; threadId: string; body: string },
): Promise<SupportMessageView> {
  const thread = await loadConsumerThread(db, input.userId, input.threadId);
  return insertMessage(db, thread, { authorKind: "consumer", authorId: input.userId, body: input.body });
}

export async function postPublisherMessage(
  db: Db,
  input: { orgId: string; actorId: string; threadId: string; body: string },
): Promise<SupportMessageView> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const thread = await loadOrgThread(db, input.orgId, input.threadId);
  return insertMessage(db, thread, { authorKind: "publisher", authorId: input.actorId, body: input.body });
}

export async function listThreadsForOrg(
  db: Db,
  input: { orgId: string; userId: string },
): Promise<SupportThreadView[]> {
  await assertMember(db, input.orgId, input.userId);
  const rows = await db
    .select({ thread: supportThreads, agentSlug: agents.slug })
    .from(supportThreads)
    .leftJoin(agents, eq(supportThreads.agentId, agents.id))
    .where(eq(supportThreads.organizationId, input.orgId))
    .orderBy(desc(supportThreads.createdAt), desc(supportThreads.id))
    .limit(200);
  return rows.map((r) => threadView(r.thread, r.agentSlug));
}

export async function listThreadMessagesForOrg(
  db: Db,
  input: { orgId: string; userId: string; threadId: string },
): Promise<{ thread: SupportThreadView; items: SupportMessageView[] }> {
  await assertMember(db, input.orgId, input.userId);
  const thread = await loadOrgThread(db, input.orgId, input.threadId);
  const rows = await db
    .select()
    .from(supportMessages)
    .where(eq(supportMessages.threadId, thread.id))
    .orderBy(asc(supportMessages.createdAt), asc(supportMessages.id));
  return {
    thread: threadView(thread, await loadThreadSlug(db, thread.agentId)),
    items: rows.map(messageView),
  };
}

export async function listThreadMessagesForConsumer(
  db: Db,
  input: { userId: string; threadId: string },
): Promise<{ thread: SupportThreadView; items: SupportMessageView[] }> {
  const thread = await loadConsumerThread(db, input.userId, input.threadId);
  const rows = await db
    .select()
    .from(supportMessages)
    .where(eq(supportMessages.threadId, thread.id))
    .orderBy(asc(supportMessages.createdAt), asc(supportMessages.id));
  return {
    thread: threadView(thread, await loadThreadSlug(db, thread.agentId)),
    items: rows.map(messageView),
  };
}

/* ------------------------------ run shares ------------------------------ */

export const SHARE_SCOPES = ["summary", "full"] as const;
export const SHARE_DEFAULT_TTL_DAYS = 7;
export const SHARE_MAX_TTL_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RunShareCreated {
  shareId: string;
  token: string;
  sharePath: string;
  scope: string;
  expiresAt: string;
}

export interface RunShareRedactedInput {
  run: {
    id: string;
    task: string;
    status: string;
    costMinor: number | string;
    output?: unknown;
    createdAt?: Date | string;
    finishedAt?: Date | string | null;
  };
  events?: Array<{
    seq?: number;
    type: string;
    payload?: unknown;
    createdAt?: Date | string;
  }>;
  scope?: string;
  expiresAt?: Date | string | null;
  organizationId?: string | null;
}

export interface RunShareRedactedView {
  runId: string;
  task: string;
  status: string;
  costMinor: number;
  output: unknown;
  events: Array<{ seq: number | null; type: string; payload: unknown; createdAt: string | null }>;
  scope: string;
  expiresAt: string | null;
  organizationId: string | null;
  createdAt: string | null;
}

const SHARE_SCRUB_MAX_DEPTH = 6;
const SHARE_SCRUB_MAX_STRING = 4000;
const SHARE_SCRUB_MAX_ITEMS = 200;

function scrubUnknown(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    const sliced = value.length > SHARE_SCRUB_MAX_STRING ? value.slice(0, SHARE_SCRUB_MAX_STRING) : value;
    return redactSecrets(sliced);
  }
  if (Array.isArray(value)) {
    if (depth >= SHARE_SCRUB_MAX_DEPTH) return [];
    return value.slice(0, SHARE_SCRUB_MAX_ITEMS).map((v) => scrubUnknown(v, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    if (depth >= SHARE_SCRUB_MAX_DEPTH) return {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, SHARE_SCRUB_MAX_ITEMS)) {
      out[redactSecrets(k)] = scrubUnknown(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  return redactSecrets(String(value));
}

/**
 * Pure redacted shared-run view. Every string (task, output values
 * and keys, event payloads) passes through gateway redactSecrets
 * (sk-…, Bearer …, JWTs, api-key assignments, …); the task is
 * truncated to 500 chars afterwards. Both scopes produce this same
 * redacted view in v1 — "full" never exposes unredacted text.
 */
export function redactRunForShare(input: RunShareRedactedInput): RunShareRedactedView {
  const cost =
    typeof input.run.costMinor === "number"
      ? input.run.costMinor
      : Number.parseInt(String(input.run.costMinor), 10) || 0;
  return {
    runId: input.run.id,
    task: redactSecrets(input.run.task.slice(0, 500)),
    status: input.run.status,
    costMinor: cost,
    output: input.run.output === undefined ? null : scrubUnknown(input.run.output, 0),
    events: (input.events ?? []).map((e) => ({
      seq: typeof e.seq === "number" ? e.seq : null,
      type: redactSecrets(e.type),
      payload: scrubUnknown(e.payload ?? null, 0),
      createdAt: e.createdAt ? iso(e.createdAt) : null,
    })),
    scope: input.scope ?? "summary",
    expiresAt: input.expiresAt ? iso(input.expiresAt) : null,
    organizationId: input.organizationId ?? null,
    createdAt: input.run.createdAt ? iso(input.run.createdAt) : null,
  };
}

/** Pinned production-run load (mirrors routes/runs.ts loadRun). */
async function loadProductionRun(db: Db, userId: string, runId: string) {
  const rows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = rows[0];
  if (!run || (run.source != null && run.source !== "production")) {
    throw new EngagementError(404, "not_found", "Run not found.");
  }
  const role = await requireMember(db, run.workspaceId, userId);
  if (!role) throw new EngagementError(404, "not_found", "Run not found.");
  return run;
}

export async function createRunShare(
  db: Db,
  input: {
    userId: string;
    runId: string;
    orgId: string;
    scope?: string;
    expiresInDays?: number;
    now?: Date;
  },
): Promise<RunShareCreated> {
  const run = await loadProductionRun(db, input.userId, input.runId);
  const orgRows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, input.orgId));
  if (!orgRows[0]) throw new EngagementError(404, "not_found", "Organization not found.");
  const scope = input.scope ?? "summary";
  if (!(SHARE_SCOPES as readonly string[]).includes(scope)) {
    throw new EngagementError(422, "validation_failed", "Unknown share scope.", [
      { path: "scope", issue: "invalid_scope", message: `Scope must be one of: ${SHARE_SCOPES.join(", ")}.` },
    ]);
  }
  const days = input.expiresInDays ?? SHARE_DEFAULT_TTL_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > SHARE_MAX_TTL_DAYS) {
    throw new EngagementError(
      422,
      "validation_failed",
      `Expiry must be between 1 and ${SHARE_MAX_TTL_DAYS} days.`,
      [{ path: "expiresInDays", issue: "out_of_range", message: `expiresInDays must be an integer 1–${SHARE_MAX_TTL_DAYS}.` }],
    );
  }
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + days * DAY_MS);
  const token = randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const [row] = await db
    .insert(runShares)
    .values({
      runId: run.id,
      workspaceId: run.workspaceId,
      organizationId: input.orgId,
      tokenHash,
      scope,
      expiresAt,
      createdBy: input.userId,
    })
    .returning({ id: runShares.id });
  if (!row) throw new EngagementError(500, "server_error", "Could not create the share.");
  await recordAudit(db, {
    workspaceId: run.workspaceId,
    actor: input.userId,
    action: "run_share.created",
    target: "run",
    inputSummary: { runId: run.id, shareId: row.id, organizationId: input.orgId, scope },
    result: "ok",
  });
  return {
    shareId: row.id,
    token,
    sharePath: `/dev/v1/support/shared/${token}`,
    scope,
    expiresAt: iso(expiresAt),
  };
}

export async function revokeRunShare(
  db: Db,
  input: { userId: string; runId: string; shareId: string; now?: Date },
): Promise<{ shareId: string; revokedAt: string }> {
  const run = await loadProductionRun(db, input.userId, input.runId);
  const rows = await db
    .select()
    .from(runShares)
    .where(and(eq(runShares.id, input.shareId), eq(runShares.runId, run.id)));
  const share = rows[0];
  if (!share) throw new EngagementError(404, "not_found", "Share not found.");
  if (share.revokedAt) {
    return { shareId: share.id, revokedAt: iso(share.revokedAt) };
  }
  const now = input.now ?? new Date();
  const [updated] = await db
    .update(runShares)
    .set({ revokedAt: now })
    .where(and(eq(runShares.id, share.id), isNull(runShares.revokedAt)))
    .returning({ id: runShares.id, revokedAt: runShares.revokedAt });
  const revokedAt = updated?.revokedAt ?? now;
  await recordAudit(db, {
    workspaceId: run.workspaceId,
    actor: input.userId,
    action: "run_share.revoked",
    target: "run",
    inputSummary: { runId: run.id, shareId: share.id, organizationId: share.organizationId },
    result: "ok",
  });
  return { shareId: share.id, revokedAt: iso(revokedAt) };
}

/**
 * Resolve a public share token to its redacted view. Returns null
 * for unknown / revoked / expired tokens (route answers 404 — no
 * oracle distinguishing them). Successful accesses are audit-logged.
 */
export async function resolveRunShare(
  db: Db,
  input: { token: string; now?: Date },
): Promise<RunShareRedactedView | null> {
  const now = input.now ?? new Date();
  const tokenHash = createHash("sha256").update(input.token, "utf8").digest("hex");
  const rows = await db.select().from(runShares).where(eq(runShares.tokenHash, tokenHash));
  const share = rows[0];
  if (!share || share.revokedAt || share.expiresAt.getTime() <= now.getTime()) return null;
  const runRows = await db.select().from(runs).where(eq(runs.id, share.runId));
  const run = runRows[0];
  if (!run) return null;
  const eventRows = await db
    .select()
    .from(runEvents)
    .where(eq(runEvents.runId, run.id))
    .orderBy(asc(runEvents.seq), asc(runEvents.id));
  const view = redactRunForShare({
    run: {
      id: run.id,
      task: run.task,
      status: run.status,
      costMinor: run.costMinor,
      output: run.output ?? undefined,
      createdAt: run.createdAt,
      finishedAt: run.finishedAt,
    },
    events: eventRows.map((e) => ({ seq: e.seq, type: e.type, payload: e.payload, createdAt: e.createdAt })),
    scope: share.scope,
    expiresAt: share.expiresAt,
    organizationId: share.organizationId,
  });
  await recordAudit(db, {
    workspaceId: share.workspaceId,
    actor: "shared_link",
    action: "run_share.accessed",
    target: "run",
    inputSummary: { runId: run.id, shareId: share.id, organizationId: share.organizationId },
    result: "ok",
  });
  return view;
}

/* ------------------------------ webhooks ------------------------------ */

export const WEBHOOK_MAX_ATTEMPTS = 5;
export const WEBHOOK_AUTO_DISABLE_FAILURES = 10;
const WEBHOOK_TEST_EVENT = "webhook.test";

/**
 * Backoff after failure number `attempts` (post-increment count):
 * 2^attempts minutes × jitter factor in [0.8, 1.2). The exponent is
 * capped at 10 so a corrupt attempts value cannot overflow the
 * schedule. `random` is injectable for deterministic tests.
 */
export function webhookBackoffMs(attempts: number, random: () => number = Math.random): number {
  const exp = Math.max(0, Math.min(10, Math.floor(attempts)));
  const baseMs = 2 ** exp * 60_000;
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(baseMs * (0.8 + 0.4 * r));
}

export function signWebhookPayload(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

export function verifyWebhookSignature(secret: string, body: string, header: string): boolean {
  const expected = signWebhookPayload(secret, body);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(header, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface WebhookEndpointView {
  id: string;
  organizationId: string;
  url: string;
  events: string[];
  enabled: boolean;
  failureCount: number;
  createdBy: string;
  createdAt: string;
}

function endpointView(row: EndpointRow): WebhookEndpointView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    url: row.url,
    events: Array.isArray(row.events) ? row.events : [],
    enabled: row.enabled,
    failureCount: row.failureCount,
    createdBy: row.createdBy,
    createdAt: iso(row.createdAt),
  };
}

export interface WebhookDeliveryView {
  id: string;
  endpointId: string;
  organizationId: string;
  eventType: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string;
  createdAt: string;
  deliveredAt: string | null;
}

function deliveryView(row: DeliveryRow): WebhookDeliveryView {
  return {
    id: row.id,
    endpointId: row.endpointId,
    organizationId: row.organizationId,
    eventType: row.eventType,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt ? iso(row.nextAttemptAt) : null,
    lastError: row.lastError,
    createdAt: iso(row.createdAt),
    deliveredAt: row.deliveredAt ? iso(row.deliveredAt) : null,
  };
}

const EVENT_NAME_RE = /^[a-z0-9][a-z0-9_.:-]*$/i;

function normalizeEvents(events: string[] | undefined): string[] {
  if (!events) return [];
  if (!Array.isArray(events) || events.length > 50) {
    throw new EngagementError(422, "validation_failed", "At most 50 event subscriptions are allowed.", [
      { path: "events", issue: "too_many", message: "events must be an array of at most 50 strings." },
    ]);
  }
  const out: string[] = [];
  for (const raw of events) {
    const e = typeof raw === "string" ? raw.trim() : "";
    if (!e || e.length > 120 || !EVENT_NAME_RE.test(e)) {
      throw new EngagementError(422, "validation_failed", "Invalid event subscription name.", [
        { path: "events", issue: "invalid_event", message: `Invalid event subscription: ${String(raw).slice(0, 40)}` },
      ]);
    }
    if (!out.includes(e)) out.push(e);
  }
  return out;
}

export async function createEndpoint(
  db: Db,
  input: {
    orgId: string;
    actorId: string;
    url: string;
    events?: string[];
    resolver?: Resolver;
  },
): Promise<WebhookEndpointView & { secret: string }> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const url = input.url.trim();
  if (!url || url.length > 2048) {
    throw new EngagementError(422, "validation_failed", "A webhook URL is required.", [
      { path: "url", issue: "required", message: "url is required and must be at most 2048 characters." },
    ]);
  }
  const events = normalizeEvents(input.events);
  // SSRF defence at save time: https only, no credentials, host must
  // resolve only to public addresses. SsrfError propagates (routes
  // map it to 422 ssrf_blocked). `resolver` is a test seam.
  await assertPublicHttpsUrl(url, input.resolver);
  const secret = randomBytes(32).toString("base64url");
  const [row] = await db
    .insert(webhookEndpoints)
    .values({
      organizationId: input.orgId,
      url,
      secretHash: encryptSecret(secret),
      events,
      enabled: true,
      failureCount: 0,
      createdBy: input.actorId,
    })
    .returning();
  if (!row) throw new EngagementError(500, "server_error", "Could not create the webhook endpoint.");
  await recordAudit(db, {
    actor: input.actorId,
    action: "webhook_endpoint.created",
    target: "webhook_endpoint",
    inputSummary: { endpointId: row.id, organizationId: input.orgId, eventCount: events.length },
    result: "ok",
  });
  return { ...endpointView(row), secret };
}

export async function listEndpoints(
  db: Db,
  input: { orgId: string; userId: string },
): Promise<WebhookEndpointView[]> {
  await assertMember(db, input.orgId, input.userId);
  const rows = await db
    .select()
    .from(webhookEndpoints)
    .where(eq(webhookEndpoints.organizationId, input.orgId))
    .orderBy(asc(webhookEndpoints.createdAt), asc(webhookEndpoints.id));
  return rows.map(endpointView);
}

export async function deleteEndpoint(
  db: Db,
  input: { orgId: string; actorId: string; endpointId: string },
): Promise<{ deleted: true }> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const rows = await db
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.id, input.endpointId), eq(webhookEndpoints.organizationId, input.orgId)));
  if (!rows[0]) throw new EngagementError(404, "not_found", "Webhook endpoint not found.");
  await db.delete(webhookEndpoints).where(eq(webhookEndpoints.id, input.endpointId));
  await recordAudit(db, {
    actor: input.actorId,
    action: "webhook_endpoint.deleted",
    target: "webhook_endpoint",
    inputSummary: { endpointId: input.endpointId, organizationId: input.orgId },
    result: "ok",
  });
  return { deleted: true };
}

export async function dispatchWebhookEvent(
  db: Db,
  input: { organizationId: string; eventType: string; payload: Record<string, unknown> },
): Promise<{ enqueued: number; deliveryIds: string[] }> {
  const endpoints = await db
    .select()
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.organizationId, input.organizationId), eq(webhookEndpoints.enabled, true)));
  const subscribed = endpoints.filter((e) => {
    const evts = Array.isArray(e.events) ? e.events : [];
    return evts.length === 0 || evts.includes(input.eventType);
  });
  if (subscribed.length === 0) return { enqueued: 0, deliveryIds: [] };
  const inserted = await db
    .insert(webhookDeliveries)
    .values(
      subscribed.map((e) => ({
        endpointId: e.id,
        organizationId: input.organizationId,
        eventType: input.eventType,
        payload: input.payload,
        status: "pending",
        attempts: 0,
        nextAttemptAt: null,
      })),
    )
    .returning({ id: webhookDeliveries.id });
  return { enqueued: inserted.length, deliveryIds: inserted.map((r) => r.id) };
}

export async function createTestDelivery(
  db: Db,
  input: { orgId: string; actorId: string; endpointId: string; now?: Date },
): Promise<WebhookDeliveryView> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const rows = await db
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.id, input.endpointId), eq(webhookEndpoints.organizationId, input.orgId)));
  if (!rows[0]) throw new EngagementError(404, "not_found", "Webhook endpoint not found.");
  const now = input.now ?? new Date();
  const [row] = await db
    .insert(webhookDeliveries)
    .values({
      endpointId: input.endpointId,
      organizationId: input.orgId,
      eventType: WEBHOOK_TEST_EVENT,
      payload: { test: true, sentAt: iso(now) },
      status: "pending",
      attempts: 0,
      nextAttemptAt: null,
    })
    .returning();
  if (!row) throw new EngagementError(500, "server_error", "Could not enqueue the test delivery.");
  await recordAudit(db, {
    actor: input.actorId,
    action: "webhook_delivery.test_enqueued",
    target: "webhook_endpoint",
    inputSummary: { endpointId: input.endpointId, organizationId: input.orgId, deliveryId: row.id },
    result: "ok",
  });
  return deliveryView(row);
}

export type WebhookFetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
  resolver?: Resolver,
) => Promise<{ status: number; body?: string }>;

const defaultWebhookFetch: WebhookFetchFn = async (url, init, resolver) => {
  // fetchPinned (gateway/egress.ts) re-resolves and pins the IP for
  // the connection (10s internal timeout), closing the DNS-rebinding
  // window between this service's pre-assert and the connect.
  const res = await fetchPinned(url, init, resolver);
  return { status: res.status, body: res.body };
};

export interface DeliverOutcome {
  id: string;
  status: string;
  attempts: number;
  nextAttemptAt: string | null;
}

/**
 * Drain due pending deliveries (oldest first). Per delivery:
 * re-assert the endpoint URL is public https (SSRF at send time),
 * claim the row with a 2-minute lease so concurrent workers cannot
 * double-send, POST the signed body via fetchPinned (or the injected
 * fetchFn in tests), then record the outcome. Success (2xx) resets
 * the endpoint failure count; failure increments it, schedules the
 * next attempt at webhookBackoffMs, and marks the delivery 'dead'
 * after WEBHOOK_MAX_ATTEMPTS attempts. At
 * WEBHOOK_AUTO_DISABLE_FAILURES consecutive failures the endpoint is
 * disabled and audited. Deliveries for disabled endpoints are not
 * attempted (they stay pending until an operator re-enables or
 * deletes the endpoint).
 */
export async function deliverPendingWebhooks(
  db: Db,
  opts: {
    limit?: number;
    now?: Date;
    fetchFn?: WebhookFetchFn;
    resolver?: Resolver;
    random?: () => number;
    deliveryId?: string;
  } = {},
): Promise<{ attempted: number; delivered: number; failed: number; dead: number; outcomes: DeliverOutcome[] }> {
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 20)));
  const now = opts.now ?? new Date();
  const fetchFn = opts.fetchFn ?? defaultWebhookFetch;
  const conditions = [
    eq(webhookDeliveries.status, "pending"),
    eq(webhookEndpoints.enabled, true),
    or(isNull(webhookDeliveries.nextAttemptAt), lte(webhookDeliveries.nextAttemptAt, now)),
  ];
  if (opts.deliveryId) conditions.push(eq(webhookDeliveries.id, opts.deliveryId));
  const due = await db
    .select({ delivery: webhookDeliveries, endpoint: webhookEndpoints })
    .from(webhookDeliveries)
    .innerJoin(webhookEndpoints, eq(webhookDeliveries.endpointId, webhookEndpoints.id))
    .where(and(...conditions))
    .orderBy(asc(webhookDeliveries.createdAt), asc(webhookDeliveries.id))
    .limit(limit);

  const outcomes: DeliverOutcome[] = [];
  let deliveredCount = 0;
  let failedCount = 0;
  let deadCount = 0;

  for (const { delivery, endpoint } of due) {
    // Claim: lease the row for 2 minutes. A concurrent worker's claim
    // re-evaluates the due condition against the updated row and
    // finds next_attempt_at in the future, so it skips this delivery.
    const leaseUntil = new Date(now.getTime() + 120_000);
    const claimed = await db
      .update(webhookDeliveries)
      .set({ nextAttemptAt: leaseUntil })
      .where(
        and(
          eq(webhookDeliveries.id, delivery.id),
          eq(webhookDeliveries.status, "pending"),
          eq(webhookDeliveries.attempts, delivery.attempts),
          or(isNull(webhookDeliveries.nextAttemptAt), lte(webhookDeliveries.nextAttemptAt, now)),
        ),
      )
      .returning({ id: webhookDeliveries.id });
    if (!claimed[0]) continue;

    const attempts = delivery.attempts + 1;
    let failure: string | null = null;
    try {
      // SSRF defence at send time (save-time checks are not enough
      // against rebinding): re-assert before every attempt.
      await assertPublicHttpsUrl(endpoint.url, opts.resolver);
      let secret: string;
      try {
        secret = decryptSecret(endpoint.secretHash);
      } catch {
        throw new Error("webhook secret could not be decrypted (vault key unavailable)");
      }
      const body = JSON.stringify({
        event_type: delivery.eventType,
        data: delivery.payload,
        delivery_id: delivery.id,
      });
      const res = await fetchFn(endpoint.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-agentstore-signature": signWebhookPayload(secret, body),
          "x-agentstore-event": delivery.eventType,
          "x-agentstore-delivery-id": delivery.id,
        },
        body,
      }, opts.resolver);
      if (res.status >= 200 && res.status < 300) {
        await db
          .update(webhookDeliveries)
          .set({ status: "delivered", attempts, deliveredAt: now, nextAttemptAt: null, lastError: "" })
          .where(eq(webhookDeliveries.id, delivery.id));
        if (endpoint.failureCount > 0) {
          await db
            .update(webhookEndpoints)
            .set({ failureCount: 0 })
            .where(eq(webhookEndpoints.id, endpoint.id));
        }
        deliveredCount += 1;
        outcomes.push({ id: delivery.id, status: "delivered", attempts, nextAttemptAt: null });
        continue;
      }
      failure = `HTTP ${res.status}`;
    } catch (err) {
      failure =
        err instanceof SsrfError
          ? `ssrf_blocked: ${err.message}`
          : String(err instanceof Error ? err.message : err).slice(0, 300);
    }

    const isDead = attempts >= WEBHOOK_MAX_ATTEMPTS;
    const nextAttemptAt = isDead ? null : new Date(now.getTime() + webhookBackoffMs(attempts, opts.random));
    await db
      .update(webhookDeliveries)
      .set({ status: isDead ? "dead" : "pending", attempts, nextAttemptAt, lastError: failure })
      .where(eq(webhookDeliveries.id, delivery.id));
    if (isDead) deadCount += 1;
    else failedCount += 1;
    outcomes.push({
      id: delivery.id,
      status: isDead ? "dead" : "pending",
      attempts,
      nextAttemptAt: nextAttemptAt ? iso(nextAttemptAt) : null,
    });

    const failureCount = endpoint.failureCount + 1;
    if (failureCount >= WEBHOOK_AUTO_DISABLE_FAILURES && endpoint.enabled) {
      await db
        .update(webhookEndpoints)
        .set({ failureCount, enabled: false })
        .where(eq(webhookEndpoints.id, endpoint.id));
      await recordAudit(db, {
        actor: "system",
        action: "webhook_endpoint.autodisabled",
        target: "webhook_endpoint",
        inputSummary: { endpointId: endpoint.id, organizationId: endpoint.organizationId, failureCount },
        result: "ok",
      });
    } else {
      await db
        .update(webhookEndpoints)
        .set({ failureCount })
        .where(eq(webhookEndpoints.id, endpoint.id));
    }
  }

  return { attempted: outcomes.length, delivered: deliveredCount, failed: failedCount, dead: deadCount, outcomes };
}

export interface WebhookWorkerHandle {
  stop: () => void;
}

/**
 * Background webhook worker: drains due deliveries every 30s. The
 * timer is unref'd so it never keeps a process (or test run) alive;
 * overlapping ticks are skipped. Errors are logged as one JSON line
 * and never thrown. The coordinator starts this next to the outbox
 * relay / upload sweeper in index.ts.
 */
export function startWebhookWorker(
  db: Db,
  opts: { fetchFn?: WebhookFetchFn; resolver?: Resolver; intervalMs?: number } = {},
): WebhookWorkerHandle {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await deliverPendingWebhooks(db, { limit: 20, fetchFn: opts.fetchFn, resolver: opts.resolver });
    } catch (err) {
      console.error(
        JSON.stringify({ msg: "webhook worker error", error: String(err).slice(0, 200) }),
      );
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, opts.intervalMs ?? 30_000);
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}

/* ------------------------ outbox consumer hook ------------------------ */

/**
 * Outbox consumer hook (D11 -> D13 wiring): the outbox relay
 * (catalog/outbox.ts) consumes each event through this hook BEFORE
 * stamping published_at (at-least-once, D13 follow-up), so a crash
 * between consume and stamp replays the event instead of losing it.
 * Consumption is idempotent on the outbox
 * event id: deliveries carry `outboxEventId` in their payload, and a
 * replay that finds an existing delivery for the same outbox event
 * (same organization) is deduped without enqueueing again. (There is
 * no unique constraint backing this check, so it dedupes sequential
 * replays; receivers still dedupe on delivery_id — delivery remains
 * at-least-once.)
 *
 * Mapped event types are the ones actually emitted today
 * (catalog/releases.ts, catalog/reviewDecisions.ts):
 * version.published, version.suspended — plus the release.published
 * alias named in the D11 build spec. All other types are ignored.
 */
export const ENGAGEMENT_EVENT_TYPES = ["version.published", "version.suspended", "release.published"] as const;

export async function consumeEngagementEvent(
  db: Db,
  event: {
    id?: string;
    organizationId: string;
    aggregateType?: string;
    aggregateId?: string;
    eventType: string;
    payload?: Record<string, unknown>;
  },
): Promise<{ enqueued: number; deliveryIds: string[]; ignored: boolean; deduped: boolean }> {
  if (!(ENGAGEMENT_EVENT_TYPES as readonly string[]).includes(event.eventType)) {
    return { enqueued: 0, deliveryIds: [], ignored: true, deduped: false };
  }
  if (event.id) {
    const existing = await db
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.organizationId, event.organizationId),
          sql`${webhookDeliveries.payload} ->> 'outboxEventId' = ${event.id}`,
        ),
      )
      .limit(1);
    if (existing[0]) {
      return { enqueued: 0, deliveryIds: [], ignored: false, deduped: true };
    }
  }
  const data: Record<string, unknown> = { ...(event.payload ?? {}) };
  if (event.id) {
    data.outboxEventId = event.id;
    data.outbox_event_id = event.id;
  }
  if (event.aggregateId) data.aggregate_id = event.aggregateId;
  if (event.aggregateType) data.aggregate_type = event.aggregateType;
  const result = await dispatchWebhookEvent(db, {
    organizationId: event.organizationId,
    eventType: event.eventType,
    payload: data,
  });
  return { ...result, ignored: false, deduped: false };
}
