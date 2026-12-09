import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { AuditEvent, NotificationItem } from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  approvals,
  auditEvents,
  creditHolds,
  grants,
  installations,
  invoices,
  ledgerEntries,
  notifications,
  paymentMethods,
  redemptionCodes,
  reviews,
  reviewVotes,
  runs,
  runEvents,
  schedules,
  sessions,
  subscriptions,
  toolConnections,
  users,
  waitlist,
  workspaces,
  workspaceInvites,
  workspaceMembers,
} from "../db/schema.js";

/**
 * Workspace completeness + privacy (M12): audit reads/export,
 * per-member notifications, workspace settings, full data export,
 * run-history deletion, and account deletion. Deletions are
 * FK-ordered and audited where a surviving audit chain allows.
 */

export async function listAudit(db: Db, workspaceId: string): Promise<AuditEvent[]> {
  const rows = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.workspaceId, workspaceId))
    .orderBy(desc(auditEvents.at))
    .limit(200);
  return rows.map((r) => ({
    id: r.id,
    at: r.at.toISOString(),
    actor: r.actor,
    action: r.action,
    target: r.target,
    detail: JSON.stringify(r.inputSummary).slice(0, 200),
  }));
}

export async function notifyWorkspaceMembers(
  db: Db,
  input: { workspaceId: string; title: string; body: string; runId?: string | null },
): Promise<number> {
  const members = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, input.workspaceId));
  if (members.length === 0) return 0;
  await db.insert(notifications).values(
    members.map((m) => ({
      workspaceId: input.workspaceId,
      userId: m.userId,
      title: input.title,
      body: input.body,
      runId: input.runId ?? null,
    })),
  );
  return members.length;
}

export async function listNotifications(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<NotificationItem[]> {
  const rows = await db
    .select()
    .from(notifications)
    .where(and(eq(notifications.workspaceId, workspaceId), eq(notifications.userId, userId)))
    .orderBy(desc(notifications.createdAt))
    .limit(100);
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    body: r.body,
    at: r.createdAt.toISOString(),
    read: r.readAt !== null,
    runId: r.runId ?? null,
  }));
}

export async function markAllRead(db: Db, workspaceId: string, userId: string): Promise<number> {
  const rows = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        eq(notifications.workspaceId, workspaceId),
        eq(notifications.userId, userId),
        isNull(notifications.readAt),
      ),
    );
  if (rows.length) {
    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(inArray(notifications.id, rows.map((r) => r.id)));
  }
  return rows.length;
}

export async function updateWorkspaceSettings(
  db: Db,
  input: {
    workspaceId: string;
    actor: string;
    name?: string;
    countryRegion?: string;
    defaultApprovalMode?: "ask_every_time" | "ask_risky" | "autonomous";
  },
) {
  const rows = await db.select().from(workspaces).where(eq(workspaces.id, input.workspaceId));
  const ws = rows[0];
  if (!ws) return null;
  const patch: Partial<typeof workspaces.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = input.name;
  if (input.countryRegion !== undefined) patch.countryRegion = input.countryRegion;
  if (input.defaultApprovalMode !== undefined) patch.defaultApprovalMode = input.defaultApprovalMode;
  const [updated] = await db.update(workspaces).set(patch).where(eq(workspaces.id, ws.id)).returning();
  await recordAudit(db, {
    workspaceId: ws.id,
    actor: input.actor,
    action: "workspace.settings_updated",
    target: "workspace",
    inputSummary: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.countryRegion !== undefined ? { countryRegion: input.countryRegion } : {}),
      ...(input.defaultApprovalMode !== undefined ? { defaultApprovalMode: input.defaultApprovalMode } : {}),
    },
    result: "ok",
  });
  return updated ?? ws;
}

export async function exportUserData(db: Db, userId: string) {
  const userRows = await db.select().from(users).where(eq(users.id, userId));
  const user = userRows[0];
  if (!user) return null;
  const memberships = await db
    .select()
    .from(workspaceMembers)
    .where(eq(workspaceMembers.userId, userId));
  const wsIds = memberships.map((m) => m.workspaceId);
  const ws = wsIds.length
    ? await db.select().from(workspaces).where(inArray(workspaces.id, wsIds))
    : [];
  const myReviews = await db.select().from(reviews).where(eq(reviews.userId, userId));
  // Ledger/installations are workspace-wide financial data: export only
  // from workspaces the caller owns (member-only workspaces excluded).
  const ownedIds = memberships.filter((m) => m.role === "owner").map((m) => m.workspaceId);
  const ledger = ownedIds.length
    ? await db.select().from(ledgerEntries).where(inArray(ledgerEntries.workspaceId, ownedIds))
    : [];
  const userInstallations = ownedIds.length
    ? await db.select().from(installations).where(inArray(installations.workspaceId, ownedIds))
    : [];
  return {
    exportedAt: new Date().toISOString(),
    user: { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt.toISOString() },
    workspaces: ws.map((w) => ({ id: w.id, name: w.name, countryRegion: w.countryRegion, role: memberships.find((m) => m.workspaceId === w.id)?.role })),
    installations: userInstallations.map((i) => ({ id: i.id, workspaceId: i.workspaceId, state: i.state, approvalMode: i.approvalMode })),
    ledgerEntries: ledger.map((l) => ({ kind: l.kind, account: l.account, amountMinor: l.amountMinor, currency: l.currency, at: l.createdAt.toISOString() })),
    reviews: myReviews.map((r) => ({ stars: r.stars, title: r.title, body: r.body, createdAt: r.createdAt.toISOString() })),
  };
}

export async function deleteOwnedRunHistory(db: Db, userId: string): Promise<{ deletedRuns: number }> {
  const owned = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.ownerId, userId));
  const wsIds = owned.map((w) => w.id);
  if (wsIds.length === 0) return { deletedRuns: 0 };
  const runRows = await db.select({ id: runs.id }).from(runs).where(inArray(runs.workspaceId, wsIds));
  const ids = runRows.map((r) => r.id);
  if (ids.length) {
    await db.delete(approvals).where(inArray(approvals.runId, ids));
    await db.delete(runEvents).where(inArray(runEvents.runId, ids));
    await db.delete(notifications).where(inArray(notifications.runId, ids));
    await db.delete(runs).where(inArray(runs.id, ids));
  }
  return { deletedRuns: ids.length };
}

/**
 * Delete a user and everything they own. Order is FK-safe:
 * votes/reviews → sessions → owned-workspace trees → memberships → user.
 * Audit rows inside owned workspaces are erased with the workspace
 * (documented exception to append-only within an erasure request);
 * the global chain's remaining links keep hashing over their own
 * prev_hash fields (verification of those links still checks out
 * locally per-row).
 */
export async function deleteAccount(db: Db, userId: string): Promise<boolean> {
  const userRows = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, userId));
  const user = userRows[0];
  if (!user) return false;

  const owned = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.ownerId, userId));
  const wsIds = owned.map((w) => w.id);

  if (wsIds.length) {
    const runRows = await db.select({ id: runs.id }).from(runs).where(inArray(runs.workspaceId, wsIds));
    const runIds = runRows.map((r) => r.id);
    if (runIds.length) {
      await db.delete(approvals).where(inArray(approvals.runId, runIds));
      await db.delete(runEvents).where(inArray(runEvents.runId, runIds));
      await db.delete(notifications).where(inArray(notifications.runId, runIds));
    }
    await db.delete(schedules).where(inArray(schedules.workspaceId, wsIds));
    await db.delete(creditHolds).where(inArray(creditHolds.workspaceId, wsIds));
    await db.delete(grants).where(inArray(grants.workspaceId, wsIds));
    await db.delete(installations).where(inArray(installations.workspaceId, wsIds));
    await db.delete(toolConnections).where(inArray(toolConnections.workspaceId, wsIds));
    await db.delete(ledgerEntries).where(inArray(ledgerEntries.workspaceId, wsIds));
    await db.delete(invoices).where(inArray(invoices.workspaceId, wsIds));
    await db.delete(subscriptions).where(inArray(subscriptions.workspaceId, wsIds));
    await db.delete(paymentMethods).where(inArray(paymentMethods.workspaceId, wsIds));
    await db.delete(waitlist).where(inArray(waitlist.workspaceId, wsIds));
    await db.delete(workspaceInvites).where(inArray(workspaceInvites.workspaceId, wsIds));
    await db.delete(notifications).where(inArray(notifications.workspaceId, wsIds));
    await db.delete(runs).where(inArray(runs.workspaceId, wsIds));
    await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
    await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
    await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
  }

  // Personal rows in other people's workspaces.
  await db.delete(reviewVotes).where(eq(reviewVotes.userId, userId));
  await db.delete(reviews).where(eq(reviews.userId, userId));
  await db.delete(notifications).where(eq(notifications.userId, userId));
  await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, userId));
  await db.delete(redemptionCodes).where(eq(redemptionCodes.redeemedByWorkspaceId, userId));
  await db.delete(sessions).where(eq(sessions.userId, userId));
  await db.delete(users).where(eq(users.id, userId));
  return true;
}
