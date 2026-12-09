// @ts-nocheck
import { createHash } from "node:crypto";
import { desc } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { auditEvents } from "./db/schema.js";

/**
 * Audit log (M1): append-only, hash-chained globally.
 * hash = sha256(prev_hash || canonical(event)). Secrets and payload
 * bodies are never recorded — callers pass safe summaries only.
 */
export async function recordAudit(
  db: Db,
  event: {
    workspaceId?: string | null;
    actor: string;
    action: string;
    target: string;
    inputSummary?: Record<string, unknown>;
    result: string;
  },
): Promise<void> {
  const last = await db
    .select({ hash: auditEvents.hash })
    .from(auditEvents)
    .orderBy(desc(auditEvents.at))
    .limit(1);
  const prevHash = last[0]?.hash ?? "";
  const canonical = JSON.stringify({
    workspaceId: event.workspaceId ?? null,
    actor: event.actor,
    action: event.action,
    target: event.target,
    inputSummary: event.inputSummary ?? {},
    result: event.result,
    at: new Date().toISOString(),
  });
  const hash = createHash("sha256").update(prevHash + canonical).digest("hex");
  await db.insert(auditEvents).values({
    workspaceId: event.workspaceId ?? null,
    actor: event.actor,
    action: event.action,
    target: event.target,
    inputSummary: event.inputSummary ?? {},
    result: event.result,
    prevHash,
    hash,
  });
}
