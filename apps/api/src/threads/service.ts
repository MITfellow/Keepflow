import { and, asc, count, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { messages, threads } from "../db/schema.js";

/**
 * Cloud session threads service (CP2, ADR-0019).
 *
 * Workspace-scoped exactly like installations/runs: every read/write
 * filters on workspace_id, and an unknown or cross-workspace thread id
 * resolves to null/false (the route maps that to a plain 404 — never a
 * 403, so existence in another workspace is not leaked).
 *
 * Auto-title (ADR-0019 §4): a thread whose title is still "" takes its
 * first user message's first 60 chars when that message is appended.
 * An assistant/system first message leaves the title empty.
 */

export interface ThreadView {
  id: string;
  title: string;
  agentSlug: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface MessageView {
  id: string;
  role: string;
  body: string;
  runId: string | null;
  createdAt: string;
}

export interface ThreadWithMessages extends ThreadView {
  messages: MessageView[];
}

export type ThreadRole = "user" | "assistant" | "system";

type ThreadRow = typeof threads.$inferSelect;
type MessageRow = typeof messages.$inferSelect;

function toThreadView(row: ThreadRow, messageCount: number): ThreadView {
  return {
    id: row.id,
    title: row.title,
    agentSlug: row.agentSlug,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    messageCount,
  };
}

function toMessageView(row: MessageRow): MessageView {
  return {
    id: row.id,
    role: row.role,
    body: row.body,
    runId: row.runId,
    createdAt: row.createdAt.toISOString(),
  };
}

async function findThread(db: Db, workspaceId: string, threadId: string): Promise<ThreadRow | null> {
  const rows = await db
    .select()
    .from(threads)
    .where(and(eq(threads.id, threadId), eq(threads.workspaceId, workspaceId)));
  return rows[0] ?? null;
}

async function messageCountFor(db: Db, threadId: string): Promise<number> {
  const rows = await db
    .select({ n: sql<number>`count(${messages.id})::int` })
    .from(messages)
    .where(eq(messages.threadId, threadId));
  return rows[0]?.n ?? 0;
}

export async function createThread(
  db: Db,
  input: { workspaceId: string; title?: string | null; agentSlug?: string | null },
): Promise<ThreadView> {
  const [row] = await db
    .insert(threads)
    .values({
      workspaceId: input.workspaceId,
      title: input.title ?? "",
      agentSlug: input.agentSlug ?? null,
      status: "active",
    })
    .returning();
  if (!row) throw new Error("thread insert returned nothing");
  return toThreadView(row, 0);
}

export async function listThreads(
  db: Db,
  input: { workspaceId: string; limit: number; offset: number },
): Promise<{ items: ThreadView[]; total: number }> {
  const limit = Math.min(100, Math.max(1, Math.floor(input.limit)));
  const offset = Math.max(0, Math.floor(input.offset));

  const totalRows = await db
    .select({ n: count(threads.id) })
    .from(threads)
    .where(eq(threads.workspaceId, input.workspaceId));
  const total = totalRows[0]?.n ?? 0;

  const rows = await db
    .select({ thread: threads, messageCount: sql<number>`count(${messages.id})::int` })
    .from(threads)
    .leftJoin(messages, eq(messages.threadId, threads.id))
    .where(eq(threads.workspaceId, input.workspaceId))
    .groupBy(threads.id)
    .orderBy(desc(threads.updatedAt))
    .limit(limit)
    .offset(offset);

  return { items: rows.map((r) => toThreadView(r.thread, r.messageCount)), total };
}

export async function getThread(
  db: Db,
  input: { workspaceId: string; threadId: string },
): Promise<ThreadWithMessages | null> {
  const thread = await findThread(db, input.workspaceId, input.threadId);
  if (!thread) return null;
  const rows = await db
    .select()
    .from(messages)
    .where(eq(messages.threadId, thread.id))
    .orderBy(asc(messages.createdAt), asc(messages.id));
  return {
    ...toThreadView(thread, rows.length),
    messages: rows.map(toMessageView),
  };
}

export async function appendMessage(
  db: Db,
  input: {
    workspaceId: string;
    threadId: string;
    role: ThreadRole;
    body: string;
    runId?: string | null;
  },
): Promise<MessageView | null> {
  const thread = await findThread(db, input.workspaceId, input.threadId);
  if (!thread) return null;

  const [row] = await db
    .insert(messages)
    .values({
      threadId: thread.id,
      role: input.role,
      body: input.body,
      runId: input.runId ?? null,
    })
    .returning();
  if (!row) throw new Error("message insert returned nothing");

  const patch: Partial<typeof threads.$inferInsert> = { updatedAt: new Date() };
  if (thread.title === "" && input.role === "user") {
    patch.title = input.body.slice(0, 60);
  }
  await db
    .update(threads)
    .set(patch)
    .where(and(eq(threads.id, thread.id), eq(threads.workspaceId, input.workspaceId)));

  return toMessageView(row);
}

export async function updateThread(
  db: Db,
  input: {
    workspaceId: string;
    threadId: string;
    title?: string;
    status?: "active" | "archived";
  },
): Promise<ThreadView | null> {
  const thread = await findThread(db, input.workspaceId, input.threadId);
  if (!thread) return null;

  const patch: Partial<typeof threads.$inferInsert> = { updatedAt: new Date() };
  if (input.title !== undefined) patch.title = input.title;
  if (input.status !== undefined) patch.status = input.status;
  const [row] = await db
    .update(threads)
    .set(patch)
    .where(and(eq(threads.id, thread.id), eq(threads.workspaceId, input.workspaceId)))
    .returning();
  const updated = row ?? thread;
  return toThreadView(updated, await messageCountFor(db, updated.id));
}

export async function deleteThread(
  db: Db,
  input: { workspaceId: string; threadId: string },
): Promise<boolean> {
  const thread = await findThread(db, input.workspaceId, input.threadId);
  if (!thread) return false;
  // Messages go with the thread via FK ON DELETE CASCADE (migration 0033).
  await db
    .delete(threads)
    .where(and(eq(threads.id, thread.id), eq(threads.workspaceId, input.workspaceId)));
  return true;
}
