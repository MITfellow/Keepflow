import { and, asc, eq, gt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { messages, threads } from "../db/schema.js";

/**
 * Sync v1 service (C-6, ADR-0024): push/pull of threads + messages
 * between a client store and the cloud PostgreSQL record.
 *
 * Identity model: the server uuid primary key stays server-owned;
 * the client's own uuid travels as `client_id` (migration 0035).
 * Push is keyed on the client id — insert-if-absent — so a repeated
 * push (retry after a network drop) converges on the same rows
 * instead of duplicating them. Items are applied sequentially,
 * threads before messages within a call, and each item either
 * applies, skips, or lands in `conflicts`; one bad item never
 * aborts the batch and nothing is ever overwritten across a
 * workspace boundary.
 *
 * Thread references are dual-form everywhere in the sync API: a
 * thread may be named by its server id OR by its client_id (the
 * form a client that created the thread locally knows). Pull
 * answers with the client-preferred form — `clientId` when the
 * thread has one, else the server id — so a pulled message can be
 * filed under its local thread without a join through the page.
 */

export type SyncRole = "user" | "assistant" | "system";

export interface SyncThreadInput {
  id: string;
  title: string;
  agentSlug: string | null;
  status: "active" | "archived";
  createdAt: string;
  updatedAt: string;
}

export interface SyncMessageInput {
  id: string;
  threadId: string;
  role: SyncRole;
  body: string;
  runId?: string | null;
  createdAt: string;
}

export interface SyncConflict {
  kind: "thread" | "message";
  id: string;
  /** other_workspace | different_body | different_thread | unknown_thread */
  reason: string;
}

export interface SyncPushResult {
  threads: { pushed: number; updated: number; skipped: number };
  messages: { pushed: number; skipped: number };
  conflicts: SyncConflict[];
}

export interface SyncThreadView {
  id: string;
  clientId: string | null;
  title: string;
  agentSlug: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface SyncMessageView {
  id: string;
  clientId: string | null;
  /** Client-preferred thread reference: the thread's clientId, else its server id. */
  threadId: string;
  role: string;
  body: string;
  runId: string | null;
  createdAt: string;
}

export interface SyncPullResult {
  threads: SyncThreadView[];
  messages: SyncMessageView[];
  serverTime: string;
}

type ThreadRow = typeof threads.$inferSelect;
type MessageRow = typeof messages.$inferSelect;

async function findThreadByClientId(db: Db, clientId: string): Promise<ThreadRow | null> {
  const rows = await db.select().from(threads).where(eq(threads.clientId, clientId)).limit(1);
  return rows[0] ?? null;
}

async function findThreadById(db: Db, threadId: string): Promise<ThreadRow | null> {
  const rows = await db.select().from(threads).where(eq(threads.id, threadId)).limit(1);
  return rows[0] ?? null;
}

/** Any-workspace thread named by clientId or server id (conflict classification only). */
async function findThreadGlobal(db: Db, ref: string): Promise<ThreadRow | null> {
  return (await findThreadByClientId(db, ref)) ?? (await findThreadById(db, ref));
}

/** Workspace-scoped thread named by clientId or server id. */
async function findThreadInWorkspace(
  db: Db,
  workspaceId: string,
  ref: string,
): Promise<ThreadRow | null> {
  const byClient = await db
    .select()
    .from(threads)
    .where(and(eq(threads.workspaceId, workspaceId), eq(threads.clientId, ref)))
    .limit(1);
  if (byClient[0]) return byClient[0];
  const rows = await db
    .select()
    .from(threads)
    .where(and(eq(threads.workspaceId, workspaceId), eq(threads.id, ref)))
    .limit(1);
  return rows[0] ?? null;
}

async function findMessageByClientId(db: Db, clientId: string): Promise<MessageRow | null> {
  const rows = await db.select().from(messages).where(eq(messages.clientId, clientId)).limit(1);
  return rows[0] ?? null;
}

async function findMessageById(db: Db, messageId: string): Promise<MessageRow | null> {
  const rows = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
  return rows[0] ?? null;
}

export async function pushSync(
  db: Db,
  input: { workspaceId: string; threads: SyncThreadInput[]; messages: SyncMessageInput[] },
): Promise<SyncPushResult> {
  const result: SyncPushResult = {
    threads: { pushed: 0, updated: 0, skipped: 0 },
    messages: { pushed: 0, skipped: 0 },
    conflicts: [],
  };

  for (const t of input.threads) {
    const existing = await findThreadGlobal(db, t.id);
    if (existing && existing.workspaceId !== input.workspaceId) {
      // Another workspace's thread: name it as a conflict, never
      // leak its contents or modify it.
      result.conflicts.push({ kind: "thread", id: t.id, reason: "other_workspace" });
      continue;
    }
    if (!existing) {
      await db.insert(threads).values({
        workspaceId: input.workspaceId,
        clientId: t.id,
        title: t.title,
        agentSlug: t.agentSlug,
        status: t.status,
        createdAt: new Date(t.createdAt),
        updatedAt: new Date(t.updatedAt),
      });
      result.threads.pushed += 1;
      continue;
    }
    // Last-write-wins on updated_at (strictly newer wins; equal or
    // older is a skip, which makes an identical re-push converge).
    if (new Date(t.updatedAt).getTime() > existing.updatedAt.getTime()) {
      await db
        .update(threads)
        .set({
          title: t.title,
          agentSlug: t.agentSlug,
          status: t.status,
          updatedAt: new Date(t.updatedAt),
        })
        .where(and(eq(threads.id, existing.id), eq(threads.workspaceId, input.workspaceId)));
      result.threads.updated += 1;
    } else {
      result.threads.skipped += 1;
    }
  }

  for (const m of input.messages) {
    const thread = await findThreadInWorkspace(db, input.workspaceId, m.threadId);
    if (!thread) {
      const global = await findThreadGlobal(db, m.threadId);
      result.conflicts.push({
        kind: "message",
        id: m.id,
        reason: global ? "other_workspace" : "unknown_thread",
      });
      continue;
    }

    const existing = (await findMessageByClientId(db, m.id)) ?? (await findMessageById(db, m.id));
    if (existing) {
      const existingThread = await findThreadById(db, existing.threadId);
      if (!existingThread || existingThread.workspaceId !== input.workspaceId) {
        result.conflicts.push({ kind: "message", id: m.id, reason: "other_workspace" });
        continue;
      }
      if (existing.threadId !== thread.id) {
        result.conflicts.push({ kind: "message", id: m.id, reason: "different_thread" });
        continue;
      }
      // Messages are immutable once stored: same body is an
      // idempotent skip, a different body is a conflict — the
      // stored body is never overwritten.
      if (existing.body !== m.body) {
        result.conflicts.push({ kind: "message", id: m.id, reason: "different_body" });
        continue;
      }
      result.messages.skipped += 1;
      continue;
    }

    await db.insert(messages).values({
      threadId: thread.id,
      clientId: m.id,
      role: m.role,
      body: m.body,
      runId: m.runId ?? null,
      createdAt: new Date(m.createdAt),
    });
    result.messages.pushed += 1;
  }

  return result;
}

export async function pullSync(
  db: Db,
  input: { workspaceId: string; since: Date; limit: number },
): Promise<SyncPullResult> {
  const serverTime = new Date().toISOString();

  const threadRows = await db
    .select()
    .from(threads)
    .where(and(eq(threads.workspaceId, input.workspaceId), gt(threads.updatedAt, input.since)))
    .orderBy(asc(threads.updatedAt), asc(threads.id))
    .limit(input.limit);

  const messageRows = await db
    .select({ message: messages, threadClientId: threads.clientId, threadServerId: threads.id })
    .from(messages)
    .innerJoin(threads, eq(messages.threadId, threads.id))
    .where(and(eq(threads.workspaceId, input.workspaceId), gt(messages.createdAt, input.since)))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(input.limit);

  return {
    threads: threadRows.map((row) => ({
      id: row.id,
      clientId: row.clientId,
      title: row.title,
      agentSlug: row.agentSlug,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    messages: messageRows.map((r) => ({
      id: r.message.id,
      clientId: r.message.clientId,
      threadId: r.threadClientId ?? r.threadServerId,
      role: r.message.role,
      body: r.message.body,
      runId: r.message.runId,
      createdAt: r.message.createdAt.toISOString(),
    })),
    serverTime,
  };
}
