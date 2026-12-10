import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { AgentDetailSchema, type AgentDetail } from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  agents,
  agentVersions,
  organizations,
  publishers,
  runs,
  runEvents,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { getAgentDetail } from "./service.js";
import { assertMember, assertWriteRole, getOrgAgent, type ListingField } from "./devListings.js";
import { contentHashOf } from "./canonical.js";
import { submitRelease, type SubmitReleaseResult } from "./releases.js";
import type { SignatureEnvelope } from "./signing.js";
import { assertRunTransition } from "../runtime/lifecycle.js";
import { getProvider, type ModelConfig } from "../runtime/provider.js";
import { createRun, executeRun, getRunEvents } from "../runtime/service.js";

/**
 * Developer Portal Studio playground (D4): recorded dry-run runs
 * against draft manifests and gated live-test runs against published
 * versions. Both are ordinary `runs` rows tagged
 * source="developer_test" with the owning organization, so Studio
 * reads stay org-scoped and production run lists never mix them in.
 *
 * Dry-runs never execute tools or call a model: a recorder writes
 * plan/tool/model steps as run events (same payload shape as the
 * runtime service) and completes with cost 0. Live-tests go through
 * the real createRun/executeRun path — including sandbox/installation
 * gates for code-kind agents — but only after the organization has
 * opted in, the caller confirms, a published version exists, and the
 * workspace kill switch is off. Honest failures surface as run events
 * from the runtime, never as fake success.
 */

export class PlaygroundError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: ListingField[];
  constructor(status: number, code: string, detail: string, fields?: ListingField[]) {
    super(detail);
    this.name = "PlaygroundError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export type PlaygroundMode = "dry-run" | "live-test";

type RunRow = typeof runs.$inferSelect;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The caller's newest workspace (mirrors billing resolveWorkspace:
 * memberships joined to workspaces, newest workspace first).
 * Playground runs always execute inside a consumer workspace, even
 * though the caller is acting through their organization.
 */
export async function resolveActorWorkspace(db: Db, userId: string): Promise<string> {
  const rows = await db
    .select({ workspaceId: workspaces.id })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(desc(workspaces.createdAt))
    .limit(1);
  const workspaceId = rows[0]?.workspaceId;
  if (!workspaceId) {
    throw new PlaygroundError(422, "no_workspace", "No workspace found for this user. Create or join a workspace first.");
  }
  return workspaceId;
}

/**
 * Platform spend cap (H-3): sums the last 24h of `runs.costMinor` for
 * platform-funded sources (developer_test + eval) owned by one
 * organization and rejects new platform-funded runs once the cap is
 * reached. Cap comes from PLATFORM_RUN_DAILY_CAP_MINOR (default
 * 50000 minor units), read at call time.
 *
 * DEFERRED DEBT: full billing-hold integration — reserve an estimated
 * hold before execution, capture actual cost on completion, release
 * the remainder (the routes/runs.ts pattern) — is NOT wired here.
 * This pre-check bounds daily platform spend per org but does not
 * reserve against concurrent runs overshooting the cap mid-flight.
 */
export const PLATFORM_RUN_DAILY_CAP_DEFAULT_MINOR = 50_000;

export function platformRunDailyCapMinor(): number {
  const raw = process.env.PLATFORM_RUN_DAILY_CAP_MINOR;
  if (raw === undefined) return PLATFORM_RUN_DAILY_CAP_DEFAULT_MINOR;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : PLATFORM_RUN_DAILY_CAP_DEFAULT_MINOR;
}

export async function assertPlatformSpendWithinCap(
  db: Db,
  input: { organizationId: string; source?: string },
): Promise<void> {
  const cap = platformRunDailyCapMinor();
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await db
    .select({ costMinor: runs.costMinor })
    .from(runs)
    .where(
      and(
        eq(runs.organizationId, input.organizationId),
        inArray(runs.source, ["developer_test", "eval"]),
        gte(runs.createdAt, since),
      ),
    );
  const spent = rows.reduce((sum, r) => sum + Number(r.costMinor), 0);
  if (spent >= cap) {
    throw new PlaygroundError(
      403,
      "platform_spend_cap_exceeded",
      `Platform run spend for this organization has reached the daily cap (${cap} minor units in the last 24 hours). Try again later.`,
    );
  }
}

/** Agent + publisher, or 404 when missing or owned by another org. */
async function findOrgAgentRow(
  db: Db,
  orgId: string,
  slug: string,
): Promise<{ agent: typeof agents.$inferSelect; publisher: typeof publishers.$inferSelect }> {
  const rows = await db
    .select({ agent: agents, publisher: publishers })
    .from(agents)
    .innerJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(and(eq(agents.slug, slug), eq(publishers.organizationId, orgId)));
  const row = rows[0];
  if (!row) throw new PlaygroundError(404, "not_found", "Agent not found.");
  return row;
}

async function loadVersionRow(
  db: Db,
  agentId: string,
  version?: string,
): Promise<{ row: typeof agentVersions.$inferSelect; manifest: AgentDetail }> {
  const row = version
    ? (
        await db
          .select()
          .from(agentVersions)
          .where(and(eq(agentVersions.agentId, agentId), eq(agentVersions.version, version)))
      )[0]
    : (
        await db
          .select()
          .from(agentVersions)
          .where(eq(agentVersions.agentId, agentId))
          .orderBy(desc(agentVersions.updatedAt), desc(agentVersions.createdAt))
          .limit(1)
      )[0];
  if (!row) throw new PlaygroundError(404, "not_found", "Version not found.");
  const parsed = AgentDetailSchema.safeParse(row.manifest);
  if (!parsed.success) throw new PlaygroundError(500, "server_error", "Stored listing is invalid.");
  return { row, manifest: parsed.data };
}

/** Append one run event (mirrors runtime/service appendEvent sequencing). */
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

/** Guarded run status transition (runtime lifecycle table). */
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

export interface PlaygroundRunSummary {
  id: string;
  agentSlug: string;
  version: string | null;
  task: string;
  status: string;
  costMinor: number;
  mode: string | null;
  source: string;
  organizationId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

function toSummary(row: RunRow): PlaygroundRunSummary {
  const input = asRecord(row.input);
  return {
    id: row.id,
    agentSlug: typeof input["agentSlug"] === "string" ? input["agentSlug"] : "",
    version: typeof input["version"] === "string" ? input["version"] : null,
    task: row.task,
    status: row.status,
    costMinor: Number(row.costMinor),
    mode: typeof input["mode"] === "string" ? input["mode"] : null,
    source: row.source,
    organizationId: row.organizationId,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
  };
}

export interface CreatePlaygroundRunInput {
  orgId: string;
  actorId: string;
  actorEmail: string;
  slug: string;
  version?: string;
  task: string;
  mode: PlaygroundMode;
  confirmLiveTest?: boolean;
  envConfig?: ModelConfig;
}

export interface CreatePlaygroundRunResult {
  runId: string;
  status: string;
  mode: PlaygroundMode;
  version: string;
  agentSlug: string;
  task: string;
  costMinor: number;
  output: unknown;
  createdAt: string;
  finishedAt: string | null;
}

function toResult(row: RunRow, mode: PlaygroundMode): CreatePlaygroundRunResult {
  const summary = toSummary(row);
  return {
    runId: row.id,
    status: row.status,
    mode,
    version: summary.version ?? "",
    agentSlug: summary.agentSlug,
    task: row.task,
    costMinor: Number(row.costMinor),
    output: row.output ?? null,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
  };
}

/** Recorded dry-run: plan/tool/model steps written as events, no real execution. */
async function executeDryRun(
  db: Db,
  input: CreatePlaygroundRunInput,
  workspaceId: string,
  agentId: string,
): Promise<CreatePlaygroundRunResult> {
  const { row: versionRow, manifest } = await loadVersionRow(db, agentId, input.version);

  const [inserted] = await db
    .insert(runs)
    .values({
      workspaceId,
      agentId,
      task: input.task,
      status: "queued",
      source: "developer_test",
      organizationId: input.orgId,
      input: {
        agentSlug: input.slug,
        version: versionRow.version,
        task: input.task,
        playground: true,
        mode: "dry-run",
      },
    })
    .returning();
  if (!inserted) throw new PlaygroundError(500, "server_error", "Could not create the playground run.");

  const startedAt = new Date();
  let run: RunRow = inserted;
  // Recorder events echo at most 500 chars of the task (the run.task
  // column and run input keep the full text).
  const taskEcho = input.task.slice(0, 500);
  await appendEvent(db, run.id, {
    type: "run.created",
    runId: run.id,
    at: Date.now(),
    agentSlug: input.slug,
    task: taskEcho,
  });
  run = await transitionRun(db, run, "starting", { startedAt });
  run = await transitionRun(db, run, "running");

  const planLines = manifest.canDo.slice(0, 3);
  const planText =
    planLines.length > 0
      ? planLines.join(" ")
      : `Recorded dry-run plan for task "${taskEcho}" against ${manifest.name} ${versionRow.version}. No tools were executed.`;

  await appendEvent(db, run.id, {
    type: "step.started",
    runId: run.id,
    at: Date.now(),
    stepId: "plan",
    title: "Plan the task",
    icon: "list",
  });
  for (const line of planLines.length > 0 ? planLines : [planText]) {
    await appendEvent(db, run.id, {
      type: "output.delta",
      runId: run.id,
      at: Date.now(),
      text: line,
    });
  }

  const toolRefs = (
    manifest.toolsUsed.length > 0
      ? manifest.toolsUsed
      : manifest.permissions.map((p) => p.scope)
  ).slice(0, 20);
  const trace: Array<{ kind: string; ref: string }> = [{ kind: "plan", ref: "plan" }];
  for (const ref of toolRefs) {
    await appendEvent(db, run.id, {
      type: "step.started",
      runId: run.id,
      at: Date.now(),
      stepId: `tool-${ref}`,
      title: ref,
      icon: "tool",
    });
    await appendEvent(db, run.id, {
      type: "step.completed",
      runId: run.id,
      at: Date.now(),
      stepId: `tool-${ref}`,
      recorded: true,
      toolExecuted: false,
      result: "(recorded dry-run — no real tool call)",
    });
    trace.push({ kind: "tool", ref });
  }

  await appendEvent(db, run.id, {
    type: "step.started",
    runId: run.id,
    at: Date.now(),
    stepId: "model",
    title: "Model step (recorded)",
    icon: "model",
  });
  await appendEvent(db, run.id, {
    type: "step.completed",
    runId: run.id,
    at: Date.now(),
    stepId: "model",
    recorded: true,
    toolExecuted: false,
    result: "(recorded dry-run — no real model call)",
  });
  trace.push({ kind: "model", ref: "model" });

  run = await transitionRun(db, run, "completed", {
    finishedAt: new Date(),
    costMinor: 0,
    output: {
      text: planText,
      providerKind: "playground-recorder",
      toolExecuted: false,
      mode: "dry-run",
      trace,
    },
  });
  await appendEvent(db, run.id, {
    type: "run.completed",
    runId: run.id,
    at: Date.now(),
    totalCostMinor: 0,
    durationMs: Math.max(0, Date.now() - startedAt.getTime()),
  });

  await recordAudit(db, {
    workspaceId,
    actor: input.actorId,
    action: "playground.dry_run",
    target: "run",
    inputSummary: {
      organizationId: input.orgId,
      slug: input.slug,
      version: versionRow.version,
      runId: run.id,
      mode: "dry-run",
    },
    result: "ok",
  });

  return toResult(run, "dry-run");
}

/** Gated live-test: real createRun/executeRun after opt-in + confirmation gates. */
async function executeLiveTest(
  db: Db,
  input: CreatePlaygroundRunInput,
): Promise<CreatePlaygroundRunResult> {
  const orgRows = await db.select().from(organizations).where(eq(organizations.id, input.orgId));
  const org = orgRows[0];
  if (!org) throw new PlaygroundError(404, "not_found", "Organization not found.");
  if (!org.liveTestEnabled) {
    throw new PlaygroundError(
      403,
      "live_test_not_enabled",
      "Live tests are not enabled for this organization. An owner or admin must opt in first.",
    );
  }
  if (input.confirmLiveTest !== true) {
    throw new PlaygroundError(
      422,
      "confirmation_required",
      "Live tests call the real model and tools. Confirm to continue.",
      [{ path: "confirmLiveTest", issue: "confirmation_required", message: "confirmLiveTest must be true" }],
    );
  }
  const published = await getAgentDetail(db, input.slug, input.version);
  if (!published) {
    throw new PlaygroundError(
      422,
      "not_published",
      "Live tests run against a published version. Publish this agent first.",
    );
  }

  const workspaceId = await resolveActorWorkspace(db, input.actorId);
  const wsRows = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  if (wsRows[0]?.killSwitchEnabled) {
    throw new PlaygroundError(403, "kill_switch_active", "Workspace kill switch is on — live tests are stopped.");
  }

  // H-3: platform spend cap, after the opt-in/confirm/published/kill-switch gates.
  await assertPlatformSpendWithinCap(db, { organizationId: input.orgId, source: "developer_test" });

  // H-5: provenance + playground flags are set atomically at INSERT
  // (no post-create tagging race where consumer lists could briefly
  // see a production-sourced developer test).
  const { run } = await createRun(db, {
    workspaceId,
    agentSlug: input.slug,
    task: input.task,
    actor: input.actorEmail,
    source: "developer_test",
    organizationId: input.orgId,
    extraInput: { playground: true, mode: "live-test" },
  });

  // Provider construction mirrors routes/runs.ts (config-driven getProvider).
  const provider = getProvider(input.envConfig ?? {});
  const finished = await executeRun(db, run.id, provider, input.actorEmail, { dryRun: false });

  await recordAudit(db, {
    workspaceId,
    actor: input.actorId,
    action: "playground.live_test",
    target: "run",
    inputSummary: {
      organizationId: input.orgId,
      slug: input.slug,
      version: published.version,
      runId: finished.id,
      mode: "live-test",
      status: finished.status,
    },
    result: finished.status === "completed" ? "ok" : "failed",
  });

  return toResult(finished, "live-test");
}

/**
 * Create a playground run (write role). Dry-run records against the
 * draft/requested version manifest; live-test executes for real
 * against the published version through the standard runtime path.
 */
export async function createPlaygroundRun(
  db: Db,
  input: CreatePlaygroundRunInput,
): Promise<CreatePlaygroundRunResult> {
  const member = await assertMember(db, input.orgId, input.actorId);
  assertWriteRole(member);
  const { agent } = await findOrgAgentRow(db, input.orgId, input.slug);

  if (input.mode === "live-test") {
    return executeLiveTest(db, input);
  }
  const workspaceId = await resolveActorWorkspace(db, input.actorId);
  return executeDryRun(db, input, workspaceId, agent.id);
}

/** The org's playground runs (developer_test source), newest first, max 50. */
export async function listPlaygroundRuns(
  db: Db,
  orgId: string,
  actorId: string,
): Promise<PlaygroundRunSummary[]> {
  await assertMember(db, orgId, actorId);
  const rows = await db
    .select()
    .from(runs)
    .where(and(eq(runs.organizationId, orgId), eq(runs.source, "developer_test")))
    .orderBy(desc(runs.createdAt))
    .limit(50);
  return rows.map(toSummary);
}

/** One playground run with its events and output snapshot (404 cross-org). */
export async function getPlaygroundRun(
  db: Db,
  orgId: string,
  actorId: string,
  runId: string,
): Promise<{ run: PlaygroundRunSummary; events: Array<Record<string, unknown>>; snapshot: unknown }> {
  await assertMember(db, orgId, actorId);
  const rows = await db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.organizationId, orgId),
        eq(runs.source, "developer_test"),
      ),
    );
  const row = rows[0];
  if (!row) throw new PlaygroundError(404, "not_found", "Playground run not found.");
  const events = await getRunEvents(db, row.id);
  return { run: toSummary(row), events, snapshot: row.output ?? null };
}

export type PackageDraftResult =
  | { packaged: true; submitted: true; release: SubmitReleaseResult }
  | {
      packaged: true;
      submitted: false;
      manifest: AgentDetail;
      instructions: string;
      contentHash: string;
    };

/**
 * Package the org's current draft manifest for release (D4). Without
 * a signature envelope this returns the manifest plus the exact
 * signing instructions (nothing is submitted); with an envelope it
 * submits through the D3 signed-release pipeline.
 */
export async function packageDraft(
  db: Db,
  input: { orgId: string; actorId: string; slug: string; envelope?: SignatureEnvelope | null },
): Promise<PackageDraftResult> {
  const member = await assertMember(db, input.orgId, input.actorId);
  assertWriteRole(member);
  const draft = await getOrgAgent(db, input.orgId, input.slug, input.actorId);

  if (input.envelope) {
    const release = await submitRelease(db, {
      orgId: input.orgId,
      actorId: input.actorId,
      source: { manifestRaw: draft.manifest },
      envelope: input.envelope,
    });
    return { packaged: true, submitted: true, release };
  }

  await recordAudit(db, {
    actor: input.actorId,
    action: "dev_agent.packaged",
    target: "agent_version",
    inputSummary: {
      organizationId: input.orgId,
      slug: input.slug,
      version: draft.version,
      contentHash: draft.contentHash.slice(0, 12),
    },
    result: "ok",
  });
  return {
    packaged: true,
    submitted: false,
    manifest: draft.manifest,
    instructions:
      "Sign canonical manifest JSON with an org signing key and submit via POST /releases or upload complete (D3).",
    contentHash: draft.contentHash || contentHashOf(draft.manifest),
  };
}
