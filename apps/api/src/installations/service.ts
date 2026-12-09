import { and, asc, desc, eq } from "drizzle-orm";
import type { AgentDetail, Installation } from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  agents,
  agentVersions,
  approvals,
  grants,
  installations,
  runs,
  schedules,
  waitlist,
} from "../db/schema.js";
import { getAgentDetail } from "../catalog/service.js";
import { createGrant, revokeGrant } from "../kernel/service.js";
import { executeRun } from "../runtime/service.js";
import type { ModelProvider } from "../runtime/provider.js";
import { CronError, nextRunAfter, parseCron } from "./schedule.js";

/**
 * Installations service (M9): pin an exact published version, create
 * frozen grants from its manifest, configure/pause, apply updates with
 * permission re-approval, trials (dry-run, server-counted), schedules,
 * and waitlist. Removing an installation revokes its grants.
 */

export class InstallationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "InstallationError";
  }
}

async function latestPublished(db: Db, slug: string, version?: string): Promise<AgentDetail | null> {
  return getAgentDetail(db, slug, version);
}

async function agentRow(db: Db, slug: string) {
  const rows = await db.select().from(agents).where(eq(agents.slug, slug));
  return rows[0] ?? null;
}

async function publishedVersionRow(
  db: Db,
  agentId: string,
  version?: string,
) {
  const rows = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agentId), eq(agentVersions.state, "published")))
    .orderBy(desc(agentVersions.publishedAt));
  if (rows.length === 0) return null;
  if (version) return rows.find((r) => r.version === version) ?? null;
  return rows[0] ?? null;
}

export function diffNewScopes(pinned: AgentDetail, latest: AgentDetail): string[] {
  const pinnedScopes = new Set(pinned.permissions.map((p) => `${p.scope}|${p.resourcePattern}|${p.risk}`));
  return latest.permissions
    .filter((p) => !pinnedScopes.has(`${p.scope}|${p.resourcePattern}|${p.risk}`))
    .map((p) => p.scope);
}

async function freezeManifestGrants(
  db: Db,
  workspaceId: string,
  installationId: string,
  agentSlug: string,
  manifest: AgentDetail,
  actor: string,
): Promise<void> {
  for (const perm of manifest.permissions) {
    await createGrant(db, {
      workspaceId,
      actor,
      installationId,
      agentSlug,
      scope: perm.scope,
      resourcePattern: perm.resourcePattern,
      risk: perm.risk,
      frozen: true,
    });
  }
}

export async function installAgent(
  db: Db,
  input: {
    workspaceId: string;
    actor: string;
    agentSlug: string;
    version?: string;
    approvalMode?: "ask_every_time" | "ask_risky" | "autonomous";
    spendCapMinor?: number | null;
    customInstructions?: string;
  },
): Promise<{ installation: typeof installations.$inferSelect; deduped: boolean; manifest: AgentDetail }> {
  const agent = await agentRow(db, input.agentSlug);
  if (!agent || agent.suspended) throw new InstallationError("not_found", "Agent not found.");
  const versionRow = await publishedVersionRow(db, agent.id, input.version);
  if (!versionRow) {
    throw new InstallationError("not_found", input.version ? "Published version not found." : "Agent has no published version.");
  }

  const existing = await db
    .select()
    .from(installations)
    .where(and(eq(installations.workspaceId, input.workspaceId), eq(installations.agentId, agent.id)));
  if (existing[0]) {
    const pinnedRows = existing[0].versionId
      ? await db.select().from(agentVersions).where(eq(agentVersions.id, existing[0].versionId))
      : [];
    const pinnedVersion = pinnedRows[0]?.version;
    const manifest = pinnedVersion
      ? await getAgentDetail(db, input.agentSlug, pinnedVersion)
      : await getAgentDetail(db, input.agentSlug);
    if (!manifest) throw new InstallationError("not_found", "Installed version is no longer published.");
    return { installation: existing[0], deduped: true, manifest };
  }

  const [row] = await db
    .insert(installations)
    .values({
      workspaceId: input.workspaceId,
      agentId: agent.id,
      versionId: versionRow.id,
      state: "active",
      approvalMode: input.approvalMode ?? "ask_risky",
      spendCapMinor: input.spendCapMinor ?? null,
      customInstructions: input.customInstructions ?? null,
    })
    .returning();
  if (!row) throw new Error("installation insert returned nothing");

  const manifest = await getAgentDetail(db, input.agentSlug, versionRow.version);
  if (!manifest) throw new InstallationError("not_found", "Published version not found.");
  await freezeManifestGrants(db, input.workspaceId, row.id, input.agentSlug, manifest, input.actor);

  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "installation.created",
    target: "installation",
    inputSummary: { agentSlug: input.agentSlug, version: versionRow.version },
    result: "ok",
  });
  return { installation: row, deduped: false, manifest };
}

export async function toContractRows(
  db: Db,
  rows: Array<typeof installations.$inferSelect>,
): Promise<Installation[]> {
  const out: Installation[] = [];
  for (const r of rows) {
    const agentRows = await db.select().from(agents).where(eq(agents.id, r.agentId));
    const slug = agentRows[0]?.slug ?? "";
    const versionRows = r.versionId
      ? await db.select().from(agentVersions).where(eq(agentVersions.id, r.versionId))
      : [];
    const pinnedVersion = versionRows[0]?.version ?? "";
    const latest = slug ? await getAgentDetail(db, slug) : null;
    const pinned = slug && pinnedVersion ? await getAgentDetail(db, slug, pinnedVersion) : null;

    const schedRows = await db
      .select()
      .from(schedules)
      .where(and(eq(schedules.installationId, r.id), eq(schedules.state, "active")))
      .orderBy(asc(schedules.nextRunAt))
      .limit(1);
    const sched = schedRows[0];

    out.push({
      id: r.id,
      agentSlug: slug,
      agentName: latest?.name ?? pinned?.name ?? slug,
      version: pinnedVersion,
      state: r.state === "paused" ? "paused" : "active",
      approvalMode: r.approvalMode,
      spendCapMinor: r.spendCapMinor,
      schedule: sched
        ? {
            id: sched.id,
            agentSlug: sched.agentSlug,
            kind: sched.kind as "once" | "cron" | "trigger",
            label: sched.label,
            state: sched.state as "active" | "paused" | "deleted",
            nextRunAt: sched.nextRunAt?.toISOString() ?? null,
          }
        : null,
      updateAvailable: Boolean(latest && pinned && latest.version !== pinned.version),
      newScopes: latest && pinned ? diffNewScopes(pinned, latest) : [],
    });
  }
  return out;
}

export async function listInstallations(db: Db, workspaceId: string): Promise<Installation[]> {
  const rows = await db
    .select()
    .from(installations)
    .where(eq(installations.workspaceId, workspaceId))
    .orderBy(desc(installations.createdAt));
  return toContractRows(db, rows);
}

export async function patchInstallation(
  db: Db,
  input: {
    workspaceId: string;
    installationId: string;
    actor: string;
    state?: "active" | "paused";
    approvalMode?: "ask_every_time" | "ask_risky" | "autonomous";
    spendCapMinor?: number | null;
    customInstructions?: string;
  },
) {
  const rows = await db
    .select()
    .from(installations)
    .where(and(eq(installations.id, input.installationId), eq(installations.workspaceId, input.workspaceId)));
  const row = rows[0];
  if (!row) return null;
  const patch: Partial<typeof installations.$inferInsert> = { updatedAt: new Date() };
  if (input.state) patch.state = input.state;
  if (input.approvalMode) patch.approvalMode = input.approvalMode;
  if (input.spendCapMinor !== undefined) patch.spendCapMinor = input.spendCapMinor;
  if (input.customInstructions !== undefined) patch.customInstructions = input.customInstructions;
  const [updated] = await db.update(installations).set(patch).where(eq(installations.id, row.id)).returning();
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "installation.updated",
    target: "installation",
    inputSummary: { state: input.state ?? null, approvalMode: input.approvalMode ?? null },
    result: "ok",
  });
  return updated ?? row;
}

export async function removeInstallation(
  db: Db,
  input: { workspaceId: string; installationId: string; actor: string },
): Promise<boolean> {
  const rows = await db
    .select()
    .from(installations)
    .where(and(eq(installations.id, input.installationId), eq(installations.workspaceId, input.workspaceId)));
  const row = rows[0];
  if (!row) return false;

  const grantRows = await db
    .select()
    .from(grants)
    .where(and(eq(grants.installationId, row.id), eq(grants.state, "active")));
  for (const g of grantRows) {
    await revokeGrant(db, { workspaceId: input.workspaceId, grantId: g.id, actor: input.actor });
  }
  await db.delete(schedules).where(eq(schedules.installationId, row.id));
  // Sever FK references (history preserved): grants keep their revoked
  // rows unlinked; runs keep their history unlinked.
  await db.update(grants).set({ installationId: null }).where(eq(grants.installationId, row.id));
  await db.update(runs).set({ installationId: null }).where(eq(runs.installationId, row.id));
  await db.delete(installations).where(eq(installations.id, row.id));
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "installation.removed",
    target: "installation",
    inputSummary: { grantsRevoked: grantRows.length },
    result: "ok",
  });
  return true;
}

export type ApplyResult =
  | { updated: true; version: string }
  | { updated: false; needsApproval: true; approvalId: string; newScopes: string[] }
  | { updated: false; needsApproval: false; reason: string };

export async function applyUpdate(
  db: Db,
  input: { workspaceId: string; installationId: string; actor: string },
): Promise<ApplyResult> {
  const rows = await db
    .select()
    .from(installations)
    .where(and(eq(installations.id, input.installationId), eq(installations.workspaceId, input.workspaceId)));
  const row = rows[0];
  if (!row) throw new InstallationError("not_found", "Installation not found.");

  const agentRows = await db.select().from(agents).where(eq(agents.id, row.agentId));
  const slug = agentRows[0]?.slug ?? "";
  const latestRow = await publishedVersionRow(db, row.agentId);
  if (!latestRow) throw new InstallationError("not_found", "No published version available.");
  if (row.versionId === latestRow.id) {
    return { updated: false, needsApproval: false, reason: "already_current" };
  }

  const pinnedRows = row.versionId
    ? await db.select().from(agentVersions).where(eq(agentVersions.id, row.versionId))
    : [];
  const pinnedVersion = pinnedRows[0]?.version ?? "";
  const pinned = await getAgentDetail(db, slug, pinnedVersion);
  const latest = await getAgentDetail(db, slug, latestRow.version);
  if (!pinned || !latest) throw new InstallationError("not_found", "Version detail unavailable.");
  const newScopes = diffNewScopes(pinned, latest);

  if (newScopes.length > 0) {
    // Pending update approval? Reuse if already approved.
    const runRows = await db
      .select()
      .from(runs)
      .where(and(eq(runs.workspaceId, input.workspaceId), eq(runs.task, `update:${slug}:${latest.version}`)))
      .orderBy(desc(runs.createdAt))
      .limit(1);
    const pendingRun = runRows[0];
    if (pendingRun) {
      const approvalRows = await db
        .select()
        .from(approvals)
        .where(eq(approvals.runId, pendingRun.id))
        .orderBy(desc(approvals.createdAt))
        .limit(1);
      const ap = approvalRows[0];
      if (ap && (ap.state === "approved" || ap.state === "edited")) {
        // fall through to apply
      } else if (ap && ap.state === "pending") {
        return { updated: false, needsApproval: true, approvalId: ap.id, newScopes };
      } else if (ap) {
        return { updated: false, needsApproval: false, reason: `approval_${ap.state}` };
      }
    } else {
      const [run] = await db
        .insert(runs)
        .values({
          workspaceId: input.workspaceId,
          installationId: row.id,
          task: `update:${slug}:${latest.version}`,
          status: "waiting_approval",
          input: { kind: "update", fromVersion: pinned.version, toVersion: latest.version, newScopes },
        })
        .returning({ id: runs.id });
      if (!run) throw new Error("update run insert failed");
      const { createApproval } = await import("../kernel/service.js");
      const approval = await createApproval(db, {
        workspaceId: input.workspaceId,
        runId: run.id,
        actor: input.actor,
        title: `Update ${latest.name} to ${latest.version}`,
        preview: `New permissions: ${newScopes.join(", ")}. Approve to apply the update.`,
        details: { installationId: row.id, newScopes, fromVersion: pinned.version, toVersion: latest.version },
        risk: "high",
      });
      if (!approval) throw new Error("update approval insert failed");
      return { updated: false, needsApproval: true, approvalId: approval.id, newScopes };
    }
  }

  await db
    .update(installations)
    .set({ versionId: latestRow.id, updatedAt: new Date() })
    .where(eq(installations.id, row.id));
  await freezeManifestGrants(db, input.workspaceId, row.id, slug, latest, input.actor);
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "installation.updated_version",
    target: "installation",
    inputSummary: { fromVersion: pinned.version, toVersion: latest.version },
    result: "ok",
  });
  return { updated: true, version: latest.version };
}

// ---------------------------------------------------------------------------
// Trials (dry-run recorder with server-counted limits)
// ---------------------------------------------------------------------------

export const DEFAULT_TRIAL_LIMIT = 3;

export async function countTrials(db: Db, workspaceId: string, agentSlug: string): Promise<number> {
  const rows = await db
    .select()
    .from(runs)
    .where(eq(runs.workspaceId, workspaceId));
  return rows.filter((r) => {
    const input = (r.input ?? {}) as { trial?: boolean; agentSlug?: string };
    return input.trial === true && input.agentSlug === agentSlug;
  }).length;
}

export async function startTrial(
  db: Db,
  input: { workspaceId: string; agentSlug: string; task: string; actor: string },
  provider: ModelProvider,
) {
  const agent = await getAgentDetail(db, input.agentSlug);
  if (!agent) throw new InstallationError("not_found", "Agent not found.");
  const limit = agent.pricing.trialRunCount ?? DEFAULT_TRIAL_LIMIT;
  const used = await countTrials(db, input.workspaceId, input.agentSlug);
  if (used >= limit) {
    throw new InstallationError("trial_exhausted", `Free trial runs used up (${limit}). Add the agent to keep going.`);
  }

  const { createRun } = await import("../runtime/service.js");
  const { run } = await createRun(db, {
    workspaceId: input.workspaceId,
    agentSlug: input.agentSlug,
    task: input.task,
    actor: input.actor,
    trial: true,
  });

  const finished = await executeRun(db, run.id, provider, input.actor, { dryRun: true });
  return {
    runId: finished.id,
    status: finished.status,
    trialsLeft: Math.max(0, limit - (used + 1)),
    output: finished.output ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

export async function createSchedule(
  db: Db,
  input: {
    workspaceId: string;
    installationId: string;
    actor: string;
    task: string;
    kind: "once" | "cron" | "trigger";
    label: string;
    cronExpr?: string;
    runAt?: string;
  },
) {
  const inst = await db
    .select()
    .from(installations)
    .where(and(eq(installations.id, input.installationId), eq(installations.workspaceId, input.workspaceId)));
  const instRow = inst[0];
  if (!instRow) throw new InstallationError("not_found", "Installation not found.");

  const agentRows = await db.select().from(agents).where(eq(agents.id, instRow.agentId));
  const slug = agentRows[0]?.slug ?? "";

  let nextRunAt: Date | null = null;
  if (input.kind === "once") {
    if (!input.runAt) throw new InstallationError("validation_error", "runAt is required for once schedules.");
    nextRunAt = new Date(input.runAt);
    if (Number.isNaN(nextRunAt.getTime())) {
      throw new InstallationError("validation_error", "runAt must be an ISO timestamp.");
    }
  } else if (input.kind === "cron") {
    if (!input.cronExpr) throw new InstallationError("validation_error", "cronExpr is required for cron schedules.");
    try {
      parseCron(input.cronExpr);
      nextRunAt = nextRunAfter(input.cronExpr, new Date());
    } catch (e) {
      if (e instanceof CronError) throw new InstallationError("validation_error", e.message);
      throw e;
    }
  }

  const [row] = await db
    .insert(schedules)
    .values({
      workspaceId: input.workspaceId,
      installationId: input.installationId,
      agentSlug: slug,
      task: input.task,
      kind: input.kind,
      label: input.label,
      cronExpr: input.cronExpr ?? null,
      state: "active",
      nextRunAt,
    })
    .returning();
  if (!row) throw new Error("schedule insert returned nothing");
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "schedule.created",
    target: "schedule",
    inputSummary: { kind: input.kind, agentSlug: slug },
    result: "ok",
  });
  return row;
}

export async function listSchedules(db: Db, workspaceId: string, installationId?: string) {
  const rows = installationId
    ? await db.select().from(schedules).where(and(eq(schedules.workspaceId, workspaceId), eq(schedules.installationId, installationId)))
    : await db.select().from(schedules).where(eq(schedules.workspaceId, workspaceId));
  return rows
    .filter((r) => r.state !== "deleted")
    .sort((a, b) => (a.nextRunAt?.getTime() ?? Infinity) - (b.nextRunAt?.getTime() ?? Infinity));
}

export async function patchSchedule(
  db: Db,
  input: { workspaceId: string; scheduleId: string; actor: string; state?: "active" | "paused" | "deleted"; label?: string; task?: string },
) {
  const rows = await db
    .select()
    .from(schedules)
    .where(and(eq(schedules.id, input.scheduleId), eq(schedules.workspaceId, input.workspaceId)));
  const row = rows[0];
  if (!row) return null;
  const patch: Partial<typeof schedules.$inferInsert> = { updatedAt: new Date() };
  if (input.state) patch.state = input.state;
  if (input.label) patch.label = input.label;
  if (input.task) patch.task = input.task;
  if (input.state === "active" && row.kind === "cron" && row.cronExpr) {
    patch.nextRunAt = nextRunAfter(row.cronExpr, new Date());
  }
  const [updated] = await db.update(schedules).set(patch).where(eq(schedules.id, row.id)).returning();
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "schedule.updated",
    target: "schedule",
    inputSummary: { state: input.state ?? null },
    result: "ok",
  });
  return updated ?? row;
}

/** Execute all due active schedules in a workspace. Returns run ids created. */
export async function runDueSchedules(
  db: Db,
  workspaceId: string,
  provider: ModelProvider,
  actor: string,
  now: Date = new Date(),
): Promise<{ executed: string[]; skipped: Array<{ scheduleId: string; reason: string }> }> {
  const rows = await db
    .select()
    .from(schedules)
    .where(and(eq(schedules.workspaceId, workspaceId), eq(schedules.state, "active")));
  const executed: string[] = [];
  const skipped: Array<{ scheduleId: string; reason: string }> = [];

  for (const s of rows) {
    if (!s.nextRunAt || s.nextRunAt.getTime() > now.getTime()) continue;
    // Installation must exist and be active.
    const inst = await db.select().from(installations).where(eq(installations.id, s.installationId));
    if (!inst[0] || inst[0].state !== "active") {
      skipped.push({ scheduleId: s.id, reason: "installation_inactive" });
      continue;
    }
    const { createRun } = await import("../runtime/service.js");
    const { run } = await createRun(db, {
      workspaceId,
      agentSlug: s.agentSlug,
      task: s.task,
      actor,
    });
    const finished = await executeRun(db, run.id, provider, actor);
    executed.push(finished.id);

    const next = s.kind === "cron" && s.cronExpr ? nextRunAfter(s.cronExpr, now) : null;
    await db
      .update(schedules)
      .set({
        lastRunAt: now,
        nextRunAt: next,
        state: s.kind === "once" ? "paused" : s.state,
        updatedAt: new Date(),
      })
      .where(eq(schedules.id, s.id));
  }
  return { executed, skipped };
}

// ---------------------------------------------------------------------------
// Waitlist
// ---------------------------------------------------------------------------

export async function joinWaitlist(
  db: Db,
  input: { agentSlug: string; email: string; workspaceId?: string | null },
): Promise<{ waitlisted: true; deduped: boolean }> {
  const email = input.email.toLowerCase();
  const existing = await db
    .select({ id: waitlist.id })
    .from(waitlist)
    .where(and(eq(waitlist.agentSlug, input.agentSlug), eq(waitlist.email, email)))
    .limit(1);
  if (existing[0]) return { waitlisted: true, deduped: true };
  await db.insert(waitlist).values({
    agentSlug: input.agentSlug,
    email,
    workspaceId: input.workspaceId ?? null,
  });
  return { waitlisted: true, deduped: false };
}

export async function listWaitlist(db: Db, workspaceId: string) {
  return db.select().from(waitlist).where(eq(waitlist.workspaceId, workspaceId)).orderBy(desc(waitlist.createdAt));
}
