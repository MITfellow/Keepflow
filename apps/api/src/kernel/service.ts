import { and, desc, eq, inArray } from "drizzle-orm";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import { approvals, grants, runs, workspaces } from "../db/schema.js";
import { scanForInjection } from "./injection.js";
import { notifyWorkspaceMembers } from "../workspace/service.js";
import {
  decide,
  type ApprovalMode,
  type Decision,
  type Grant as PolicyGrant,
  type Risk,
} from "./policy.js";

/**
 * Kernel service (M5): grants CRUD, policy evaluation against live
 * workspace state (kill switch, approval mode, grants), approvals with
 * expiry + idempotent decisions, and the kill switch itself.
 * All mutations are audited; cross-tenant access returns null → 404.
 */

export interface GrantRecord {
  id: string;
  workspaceId: string;
  installationId: string | null;
  agentSlug: string | null;
  scope: string;
  resourcePattern: string;
  risk: string;
  state: string;
  frozen: boolean;
  frozenSnapshot: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export async function createGrant(
  db: Db,
  input: {
    workspaceId: string;
    actor: string;
    installationId?: string | null;
    agentSlug?: string | null;
    scope: string;
    resourcePattern: string;
    risk?: string;
    frozen?: boolean;
  },
): Promise<GrantRecord> {
  const risk = input.risk ?? "medium";
  const frozen = input.frozen ?? false;
  const [row] = await db
    .insert(grants)
    .values({
      workspaceId: input.workspaceId,
      installationId: input.installationId ?? null,
      agentSlug: input.agentSlug ?? null,
      scope: input.scope,
      resourcePattern: input.resourcePattern,
      risk,
      state: "active",
      frozen,
      frozenSnapshot: frozen
        ? { scope: input.scope, resourcePattern: input.resourcePattern, risk }
        : null,
    })
    .returning();
  if (!row) throw new Error("grant insert returned nothing");
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "grant.created",
    target: "grant",
    inputSummary: { scope: input.scope, resourcePattern: input.resourcePattern, risk, frozen },
    result: "ok",
  });
  return row as GrantRecord;
}

export async function listGrants(
  db: Db,
  workspaceId: string,
  state?: string,
): Promise<GrantRecord[]> {
  const rows = state
    ? await db.select().from(grants).where(and(eq(grants.workspaceId, workspaceId), eq(grants.state, state))).orderBy(desc(grants.createdAt))
    : await db.select().from(grants).where(eq(grants.workspaceId, workspaceId)).orderBy(desc(grants.createdAt));
  return rows as unknown as GrantRecord[];
}

export async function revokeGrant(
  db: Db,
  input: { workspaceId: string; grantId: string; actor: string },
): Promise<boolean> {
  const rows = await db
    .select()
    .from(grants)
    .where(and(eq(grants.id, input.grantId), eq(grants.workspaceId, input.workspaceId)));
  const grant = rows[0];
  if (!grant) return false;
  if (grant.state !== "revoked") {
    await db.update(grants).set({ state: "revoked" }).where(eq(grants.id, grant.id));
    await recordAudit(db, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      action: "grant.revoked",
      target: "grant",
      inputSummary: { scope: grant.scope, resourcePattern: grant.resourcePattern },
      result: "ok",
    });
  }
  return true;
}

export interface EvaluateInput {
  scope: string;
  resourcePattern: string;
  risk: Risk;
  alwaysRequiresApproval?: boolean;
  costMinor?: number;
  spendCapMinor?: number | null;
  untrustedText?: string;
}

export interface EvaluateResult extends Decision {
  injectionFlags: string[];
}

export async function evaluateForWorkspace(
  db: Db,
  workspaceId: string,
  input: EvaluateInput,
  agentSlug?: string,
): Promise<EvaluateResult | null> {
  const wsRows = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  const ws = wsRows[0];
  if (!ws) return null;

  const grantRows = await db
    .select()
    .from(grants)
    .where(and(eq(grants.workspaceId, workspaceId), eq(grants.state, "active")));
  const scopedGrants = agentSlug
    ? grantRows.filter((g) => g.agentSlug === null || g.agentSlug === agentSlug)
    : grantRows;

  const policyGrants: PolicyGrant[] = scopedGrants.map((g) => ({
    id: g.id,
    scope: g.scope,
    resourcePattern: g.resourcePattern,
    risk: g.risk,
    state: g.state,
    frozen: g.frozen,
    frozenSnapshot: (g.frozenSnapshot as PolicyGrant["frozenSnapshot"]) ?? null,
  }));

  const flags = input.untrustedText ? scanForInjection(input.untrustedText) : [];
  const decision = decide({
    killSwitchEnabled: ws.killSwitchEnabled,
    approvalMode: ws.defaultApprovalMode as ApprovalMode,
    grants: policyGrants,
    request: {
      scope: input.scope,
      resourcePattern: input.resourcePattern,
      risk: input.risk,
      alwaysRequiresApproval: input.alwaysRequiresApproval,
      costMinor: input.costMinor,
      spendCapMinor: input.spendCapMinor ?? undefined,
      injectionFlagCount: flags.length,
    },
  });
  return { ...decision, injectionFlags: flags.map((f) => f.pattern) };
}

export async function setKillSwitch(
  db: Db,
  input: { workspaceId: string; enabled: boolean; actor: string },
): Promise<boolean> {
  const rows = await db.select().from(workspaces).where(eq(workspaces.id, input.workspaceId));
  if (!rows[0]) return false;
  await db
    .update(workspaces)
    .set({ killSwitchEnabled: input.enabled, updatedAt: new Date() })
    .where(eq(workspaces.id, input.workspaceId));
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: input.enabled ? "workspace.kill_switch_on" : "workspace.kill_switch_off",
    target: "workspace",
    result: "ok",
  });
  return true;
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

export type ApprovalDecision = "approved" | "edited" | "denied";

export async function createApproval(
  db: Db,
  input: {
    workspaceId: string;
    runId: string;
    actor: string;
    title: string;
    preview: string;
    details: Record<string, unknown>;
    risk?: string;
    ttlMinutes?: number;
  },
) {
  const runRows = await db
    .select({ id: runs.id, workspaceId: runs.workspaceId })
    .from(runs)
    .where(eq(runs.id, input.runId));
  const run = runRows[0];
  if (!run || run.workspaceId !== input.workspaceId) return null;

  const expiresAt = new Date(Date.now() + (input.ttlMinutes ?? 30) * 60_000);
  const [row] = await db
    .insert(approvals)
    .values({
      runId: input.runId,
      title: input.title,
      preview: input.preview,
      details: input.details,
      risk: input.risk ?? "medium",
      state: "pending",
      expiresAt,
      createdByActor: input.actor,
    })
    .returning();
  if (!row) throw new Error("approval insert returned nothing");
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "approval.created",
    target: "approval",
    inputSummary: { runId: input.runId, risk: row.risk },
    result: "ok",
  });
  await notifyWorkspaceMembers(db, {
    workspaceId: input.workspaceId,
    title: "Approval requested",
    body: input.preview,
    runId: input.runId,
  });
  return row;
}

async function expireIfNeeded(db: Db, approval: typeof approvals.$inferSelect) {
  if (approval.state === "pending" && approval.expiresAt.getTime() < Date.now()) {
    await db.update(approvals).set({ state: "expired" }).where(eq(approvals.id, approval.id));
    return { ...approval, state: "expired" };
  }
  return approval;
}

export async function listApprovals(db: Db, workspaceId: string, state?: string) {
  const runRows = await db
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.workspaceId, workspaceId));
  const runIds = runRows.map((r) => r.id);
  if (runIds.length === 0) return [];
  let rows = await db
    .select()
    .from(approvals)
    .where(inArray(approvals.runId, runIds))
    .orderBy(desc(approvals.createdAt));
  rows = await Promise.all(rows.map((r) => expireIfNeeded(db, r)));
  if (state) rows = rows.filter((r) => r.state === state);
  return rows;
}

export type DecideResult =
  | { status: "decided"; state: string; idempotent: boolean }
  | { status: "conflict"; state: string }
  | { status: "expired"; state: "expired" }
  | { status: "not_found" };

export async function decideApproval(
  db: Db,
  input: { approvalId: string; decision: ApprovalDecision; actor: string },
): Promise<DecideResult> {
  const rows = await db.select().from(approvals).where(eq(approvals.id, input.approvalId));
  const approval = rows[0];
  if (!approval) return { status: "not_found" };

  const current = await expireIfNeeded(db, approval);
  if (current.state === "expired") {
    return { status: "expired", state: "expired" };
  }
  if (current.state !== "pending") {
    if (current.state === input.decision) {
      return { status: "decided", state: current.state, idempotent: true };
    }
    return { status: "conflict", state: current.state };
  }

  // Atomic claim: exactly one concurrent decision transitions
  // pending→decided; losers re-read and resolve idempotent/conflict.
  const claimed = await db
    .update(approvals)
    .set({ state: input.decision })
    .where(and(eq(approvals.id, approval.id), eq(approvals.state, "pending")))
    .returning({ id: approvals.id });
  if (!claimed[0]) {
    const again = await db.select().from(approvals).where(eq(approvals.id, approval.id));
    const state = again[0]?.state ?? "unknown";
    if (state === input.decision) return { status: "decided", state, idempotent: true };
    if (state === "expired") return { status: "expired", state: "expired" };
    return { status: "conflict", state };
  }

  const runRows = await db
    .select({ workspaceId: runs.workspaceId })
    .from(runs)
    .where(eq(runs.id, approval.runId));
  await recordAudit(db, {
    workspaceId: runRows[0]?.workspaceId ?? null,
    actor: input.actor,
    action: `approval.${input.decision}`,
    target: "approval",
    inputSummary: { runId: approval.runId },
    result: "ok",
  });
  if (runRows[0]?.workspaceId) {
    await notifyWorkspaceMembers(db, {
      workspaceId: runRows[0].workspaceId,
      title: `Approval ${input.decision}`,
      body: approval.preview,
      runId: approval.runId,
    });
  }
  return { status: "decided", state: input.decision, idempotent: false };
}
