import { and, asc, desc, eq } from "drizzle-orm";
import type { AgentDetail, RunSummary } from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import { approvals, runs, runEvents, agentFiles, agents, agentVersions, installations, workspaces } from "../db/schema.js";
import { getAgentDetail } from "../catalog/service.js";
import { executeTool } from "../gateway/service.js";
import { createApproval, evaluateForWorkspace } from "../kernel/service.js";
import { redactSecrets } from "../gateway/redact.js";
import { runInWslSandbox, SandboxUnavailableError } from "./sandbox.js";
import { assertRunTransition, isTerminal } from "./lifecycle.js";
import type { ModelProvider } from "./provider.js";

/**
 * Runtime service (M7): declarative run execution with the full
 * lifecycle, append-only events, policy-gated tool steps via the
 * gateway, approval pause/resume, and stop. Package code is never
 * executed here (code agents need the M9 sandbox worker); step counts
 * and wall time are hard-bounded. Provider output is untrusted text:
 * redacted before display/storage in events.
 */

export class RunError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RunError";
  }
}

const TOOL_SLUG_BY_PREFIX: Record<string, string> = {
  calendar: "calendar",
  mail: "mail",
  docs: "notes",
  notes: "notes",
  files: "files",
  web: "web-search",
  browser: "browser",
  search: "web-search",
  contacts: "contacts",
  tasks: "tasks",
  sheets: "spreadsheets",
  crm: "crm",
  code: "code-runner",
};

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

async function transition(
  db: Db,
  run: typeof runs.$inferSelect,
  to: string,
  patch: Partial<typeof runs.$inferInsert> = {},
): Promise<typeof runs.$inferSelect> {
  assertRunTransition(run.status, to);
  const [updated] = await db
    .update(runs)
    .set({ status: to as typeof runs.$inferInsert.status, ...patch, updatedAt: new Date() })
    .where(eq(runs.id, run.id))
    .returning();
  if (!updated) throw new Error("run update returned nothing");
  return updated;
}

export interface CreateRunInput {
  workspaceId: string;
  agentSlug: string;
  task: string;
  actor: string;
  idempotencyKey?: string;
  trial?: boolean;
  /**
   * Run provenance (H-5), set atomically at INSERT: "production"
   * (default) for consumer runs, "developer_test" for playground
   * live-tests, "eval" for eval-suite executor runs. Null source in
   * legacy rows counts as production everywhere it is filtered.
   */
  source?: string;
  /** Owning organization for non-production runs; null for production. */
  organizationId?: string | null;
  /** Extra keys merged into the run input JSON at INSERT (e.g. playground mode). */
  extraInput?: Record<string, unknown>;
}

export async function createRun(
  db: Db,
  input: CreateRunInput,
): Promise<{ run: typeof runs.$inferSelect; agent: AgentDetail; deduped: boolean }> {
  if (input.idempotencyKey) {
    const existing = await db
      .select()
      .from(runs)
      .where(and(eq(runs.workspaceId, input.workspaceId), eq(runs.idempotencyKey, input.idempotencyKey)));
    const prior = existing[0];
    if (prior) {
      const agent = await getAgentDetail(db, input.agentSlug);
      if (!agent) throw new RunError("not_found", "Agent not found.");
      return { run: prior, agent, deduped: true };
    }
  }

  const agent = await getAgentDetail(db, input.agentSlug);
  if (!agent) throw new RunError("not_found", "Agent not found or not published.");

  const [run] = await db
    .insert(runs)
    .values({
      workspaceId: input.workspaceId,
      task: input.task,
      status: "queued",
      source: input.source ?? "production",
      organizationId: input.organizationId ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      input: {
        agentSlug: input.agentSlug,
        version: agent.version,
        task: input.task,
        ...(input.trial ? { trial: true } : {}),
        ...(input.extraInput ?? {}),
      },
    })
    .returning();
  if (!run) throw new Error("run insert returned nothing");

  await appendEvent(db, run.id, {
    type: "run.created",
    runId: run.id,
    at: Date.now(),
    agentSlug: input.agentSlug,
    task: input.task,
  });
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "run.created",
    target: "run",
    inputSummary: { agentSlug: input.agentSlug, idempotencyKey: Boolean(input.idempotencyKey) },
    result: "ok",
  });
  return { run, agent, deduped: false };
}

/** Run the tool step through the gateway; returns outcome for the executor. */
async function runToolStep(
  db: Db,
  run: typeof runs.$inferSelect,
  agent: AgentDetail,
  actor: string,
  preApproved = false,
  checkpoint?: { toolSlug: string; action: string; scope: string; resourcePattern: string; risk: string },
) {
  const toolUsed = agent.toolsUsed?.[0];
  const prefix = (checkpoint?.scope ?? toolUsed ?? "").split(".")[0] ?? "";
  const toolSlug = checkpoint?.toolSlug ?? TOOL_SLUG_BY_PREFIX[prefix];
  if (!toolSlug) {
    await appendEvent(db, run.id, {
      type: "step.updated",
      runId: run.id,
      at: Date.now(),
      stepId: "tool",
      detail: "No connected tool step for this agent.",
    });
    return { kind: "skipped" as const };
  }

  const permission =
    agent.permissions.find((p) => p.scope === (checkpoint?.scope ?? toolUsed)) ??
    agent.permissions.find((p) => p.scope.startsWith(prefix));
  const scope = checkpoint?.scope ?? permission?.scope ?? `${toolSlug}.read`;
  const resourcePattern = checkpoint?.resourcePattern ?? permission?.resourcePattern ?? toolSlug;
  const risk = (checkpoint?.risk ?? permission?.risk ?? "medium") as "low" | "medium" | "high";
  const action = checkpoint?.action ?? "run";

  await appendEvent(db, run.id, {
    type: "tool_call.started",
    runId: run.id,
    at: Date.now(),
    stepId: "tool",
    callId: `${run.id}:tool:1`,
    toolName: toolSlug,
    inputPreview: redactSecrets(`${action} (${scope} on ${resourcePattern})`),
  });

  const result = await executeTool(db, {
    workspaceId: run.workspaceId,
    toolSlug,
    actor,
    action,
    params: { task: run.task },
    scope,
    resourcePattern,
    risk,
    alwaysRequiresApproval: permission?.alwaysRequiresApproval,
    untrustedText: run.task,
    agentSlug: agent.slug,
    riskTrusted: true,
    preApproved,
    approvalRunId: run.id,
  });

  if (result.outcome === "executed") {
    await appendEvent(db, run.id, {
      type: "tool_call.finished",
      runId: run.id,
      at: Date.now(),
      stepId: "tool",
      callId: `${run.id}:tool:1`,
      toolName: toolSlug,
      outputPreview: "Done (stand-in provider).",
      durationMs: 1,
      costMinor: 0,
    });
    return { kind: "executed" as const, toolSlug };
  }
  if (result.outcome === "needs_approval") {
    return {
      kind: "needs_approval" as const,
      toolSlug,
      approvalId: result.approvalId,
      code: result.code,
      checkpoint: { toolSlug, action, scope, resourcePattern, risk },
    };
  }
  await appendEvent(db, run.id, {
    type: "step.updated",
    runId: run.id,
    at: Date.now(),
    stepId: "tool",
    detail: `Tool step skipped: ${result.code}`,
  });
  return { kind: "skipped" as const, code: result.code };
}

export async function executeRun(
  db: Db,
  runId: string,
  provider: ModelProvider,
  actor: string,
  opts: { dryRun?: boolean } = {},
): Promise<typeof runs.$inferSelect> {
  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  let run = runRows[0];
  if (!run) throw new RunError("not_found", "Run not found.");
  if (run.status !== "queued") {
    return run; // already started/finished — execution is idempotent
  }

  const input = (run.input ?? {}) as { agentSlug?: string };
  const agent = input.agentSlug ? await getAgentDetail(db, input.agentSlug) : null;
  if (!agent) {
    run = await transition(db, run, "starting");
    run = await transition(db, run, "failed");
    await appendEvent(db, run.id, {
      type: "run.failed",
      runId: run.id,
      at: Date.now(),
      code: "agent_not_found",
      message: "The agent is no longer published.",
    });
    return run;
  }

  const startedAt = new Date();
  run = await transition(db, run, "starting", { startedAt });
  run = await transition(db, run, "running");

  const elapsed = () => Date.now() - startedAt.getTime();

  // Code-kind agents execute ONLY in the WSL2 sandbox (ADR-0004).
  if (agent.runtimeKind === "code") {
    await appendEvent(db, run.id, {
      type: "step.started",
      runId: run.id,
      at: Date.now(),
      stepId: "sandbox",
      title: "Sandbox execution",
      icon: "terminal",
    });
    const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, agent.slug));
    const versionRows = agentRows[0]
      ? await db
          .select()
          .from(agentVersions)
          .where(and(eq(agentVersions.agentId, agentRows[0].id), eq(agentVersions.version, agent.version)))
      : [];
    const versionId = versionRows[0]?.id;
    const files = versionId
      ? await db.select().from(agentFiles).where(eq(agentFiles.agentVersionId, versionId))
      : [];
    const entryCandidates = files
      .map((f) => f.path)
      .filter((p) => p.startsWith("entrypoint/"))
      .sort();
    const entrypoint = entryCandidates.find((p) => /\.(mjs|cjs|js)$/i.test(p)) ?? entryCandidates[0];

    const runIdAtFail = run.id;
    const fail = async (code: string, message: string): Promise<typeof runs.$inferSelect> => {
      const current = (await db.select().from(runs).where(eq(runs.id, runIdAtFail)))[0];
      if (!current) throw new RunError("not_found", "Run not found.");
      let latest = current;
      if (!isTerminal(current.status)) {
        latest = await transition(db, current, "failed", { finishedAt: new Date() });
      }
      await appendEvent(db, runIdAtFail, {
        type: "run.failed",
        runId: runIdAtFail,
        at: Date.now(),
        code,
        message: redactSecrets(message).slice(0, 200),
      });
      run = latest;
      return latest;
    };

    // Trial dry-run: record only, never touch the sandbox.
    if (opts.dryRun) {
      await appendEvent(db, run.id, {
        type: "output.delta",
        runId: run.id,
        at: Date.now(),
        text: "Trial (dry-run): code agent recorded, not executed. No real data touched.",
      });
      run = await transition(db, run, "completed", {
        finishedAt: new Date(),
        output: { text: "(trial dry-run) code not executed", providerKind: "dry-run", toolExecuted: false },
      });
      await appendEvent(db, run.id, {
        type: "run.completed",
        runId: run.id,
        at: Date.now(),
        totalCostMinor: 0,
        durationMs: elapsed(),
      });
      return run;
    }

    // Kill switch first (mirrors kernel precedence).
    const wsRows = await db.select().from(workspaces).where(eq(workspaces.id, run.workspaceId));
    if (wsRows[0]?.killSwitchEnabled) {
      return fail("kill_switch_active", "Workspace kill switch is on — code execution is stopped.");
    }

    // Code agents must be installed (pinned + grants) in this workspace.
    const instRows = agentRows[0]
      ? await db
          .select()
          .from(installations)
          .where(and(eq(installations.workspaceId, run.workspaceId), eq(installations.agentId, agentRows[0].id)))
      : [];
    if (!instRows[0]) {
      return fail("not_installed", "This code agent is not installed in your workspace. Add it first.");
    }

    if (!versionId || !entrypoint) {
      return fail("sandbox_not_configured", "This code agent has no stored entrypoint files. Import it as a ZIP package first.");
    }

    // Enforce kernel policy for code runs (deny-by-default grants, spend cap,
    // approval mode, injection scan). Kill switch was checked above.
    const primaryPermission =
      agent.permissions.find((p) => p.risk === "high" || p.alwaysRequiresApproval) ??
      agent.permissions[0] ?? { scope: "code.run", resourcePattern: "workspace", risk: "medium" as const, alwaysRequiresApproval: true };
    const decision = await evaluateForWorkspace(
      db,
      run.workspaceId,
      {
        scope: primaryPermission.scope,
        resourcePattern: primaryPermission.resourcePattern,
        risk: (primaryPermission.risk as "low" | "medium" | "high") ?? "medium",
        alwaysRequiresApproval: primaryPermission.alwaysRequiresApproval ?? true,
        untrustedText: run.task,
        costMinor: agent.pricing.amountMinor ?? 0,
        spendCapMinor: instRows[0].spendCapMinor,
      },
      agent.slug,
    );
    if (!decision) return fail("workspace_not_found", "Workspace not found.");
    if (decision.outcome === "deny") {
      return fail(decision.code, decision.reasons.join(" "));
    }
    if (decision.outcome === "needs_approval") {
      const approval = await createApproval(db, {
        workspaceId: run.workspaceId,
        runId: run.id,
        actor,
        title: `Approve ${agent.name} code run`,
        preview: `Allow ${agent.name} to run code for: ${run.task.slice(0, 120)}`,
        details: {
          toolSlug: "code-runner",
          action: "run",
          scope: primaryPermission.scope,
          resourcePattern: primaryPermission.resourcePattern,
          risk: primaryPermission.risk,
          reason: decision.code,
          kind: "code_sandbox",
        },
        risk: primaryPermission.risk,
      });
      if (approval) {
        await appendEvent(db, run.id, {
          type: "approval.requested",
          runId: run.id,
          at: Date.now(),
          approvalId: approval.id,
          title: `Approve ${agent.name} code run`,
          preview: "A code-agent run is waiting for your approval.",
          details: { scope: primaryPermission.scope, risk: primaryPermission.risk, reason: decision.code },
          risk: (primaryPermission.risk as "low" | "medium" | "high") ?? "medium",
          expiresAt: approval.expiresAt.getTime(),
        });
        run = await transition(db, run, "waiting_approval", {
          checkpoint: {
            toolSlug: "code-runner",
            action: "run",
            scope: primaryPermission.scope,
            resourcePattern: primaryPermission.resourcePattern,
            risk: primaryPermission.risk,
            kind: "code_sandbox",
          } as unknown as Record<string, unknown>,
        });
        return run;
      }
    }
    try {
      const result = await runInWslSandbox({
        files: files.map((f) => ({ path: f.path, content: f.content })),
        entrypointPath: entrypoint,
        task: run.task,
        wallSeconds: 30,
      });
      if (result.status === "timeout") {
        return fail("sandbox_timeout", `Sandbox execution exceeded its time bound (${result.durationMs}ms).`);
      }
      if (result.status === "failed") {
        return fail("sandbox_failed", result.stderr.slice(0, 200) || "Sandbox process failed.");
      }
      const costMinor = agent.pricing.amountMinor ?? 10;
      await appendEvent(db, run.id, {
        type: "output.delta",
        runId: run.id,
        at: Date.now(),
        text: redactSecrets(result.outputText).slice(0, 4000),
      });
      run = await transition(db, run, "completed", {
        finishedAt: new Date(),
        costMinor,
        output: { text: redactSecrets(result.outputText), providerKind: "wsl2-sandbox", toolExecuted: false },
      });
      await appendEvent(db, run.id, {
        type: "run.completed",
        runId: run.id,
        at: Date.now(),
        totalCostMinor: costMinor,
        durationMs: elapsed(),
      });
      return run;
    } catch (e) {
      if (e instanceof SandboxUnavailableError) {
        return fail("sandbox_unavailable", e.message);
      }
      return fail("sandbox_failed", e instanceof Error ? e.message : "Sandbox execution failed.");
    }
  }

  let costMinor = run.costMinor;

  try {
    await appendEvent(db, run.id, {
      type: "step.started",
      runId: run.id,
      at: Date.now(),
      stepId: "plan",
      title: "Plan the task",
      icon: "list",
    });

    const completion = await provider.complete({
      system: `${agent.name}: ${agent.description}`,
      task: run.task,
      tier: agent.capabilityTier,
    });
    costMinor += completion.costMinor;
    await db.update(runs).set({ costMinor }).where(eq(runs.id, run.id));

    for (const sentence of completion.text.split(/(?<=[.!])\s+/).filter(Boolean).slice(0, 3)) {
      await appendEvent(db, run.id, {
        type: "output.delta",
        runId: run.id,
        at: Date.now(),
        text: redactSecrets(sentence),
      });
    }
    await appendEvent(db, run.id, {
      type: "cost.updated",
      runId: run.id,
      at: Date.now(),
      totalCostMinor: costMinor,
      elapsedMs: elapsed(),
    });

    const tool = opts.dryRun
      ? await (async () => {
          await appendEvent(db, run.id, {
            type: "tool_call.started",
            runId: run.id,
            at: Date.now(),
            stepId: "tool",
            callId: `${run.id}:trial:1`,
            toolName: agent.toolsUsed?.[0] ?? "tool",
            inputPreview: `Trial (dry-run): ${run.task}`,
          });
          await appendEvent(db, run.id, {
            type: "tool_call.finished",
            runId: run.id,
            at: Date.now(),
            stepId: "tool",
            callId: `${run.id}:trial:1`,
            toolName: agent.toolsUsed?.[0] ?? "tool",
            outputPreview: "Dry-run recorded — no real tool was called and no real data was touched.",
            durationMs: 1,
            costMinor: 0,
          });
          return { kind: "skipped" as const };
        })()
      : await runToolStep(db, run, agent, actor);
    if (tool.kind === "needs_approval") {
      await appendEvent(db, run.id, {
        type: "approval.requested",
        runId: run.id,
        at: Date.now(),
        approvalId: tool.approvalId,
        title: `Approve ${tool.toolSlug} step`,
        preview: "A tool step is waiting for your approval.",
        details: { toolSlug: tool.toolSlug },
        risk: "high",
        expiresAt: Date.now() + 30 * 60_000,
      });
      run = await transition(db, run, "waiting_approval", {
        checkpoint: tool.checkpoint,
      });
      return run;
    }

    await appendEvent(db, run.id, {
      type: "output.delta",
      runId: run.id,
      at: Date.now(),
      text: redactSecrets(`Finished: ${completion.text.slice(0, 200)}`),
    });
    run = await transition(db, run, "completed", {
      finishedAt: new Date(),
      costMinor,
      output: {
        text: redactSecrets(completion.text),
        providerKind: provider.kind,
        toolExecuted: tool.kind === "executed",
      },
    });
    await appendEvent(db, run.id, {
      type: "run.completed",
      runId: run.id,
      at: Date.now(),
      totalCostMinor: costMinor,
      durationMs: elapsed(),
    });
    await recordAudit(db, {
      workspaceId: run.workspaceId,
      actor,
      action: "run.completed",
      target: "run",
      inputSummary: { agentSlug: agent.slug, providerKind: provider.kind },
      result: "ok",
    });
    return run;
  } catch (err) {
    const message = redactSecrets(err instanceof Error ? err.message : "provider failed");
    const current = (await db.select().from(runs).where(eq(runs.id, runId)))[0];
    if (current && !isTerminal(current.status)) {
      run = await transition(db, current, "failed", { finishedAt: new Date(), costMinor });
    }
    await appendEvent(db, runId, {
      type: "run.failed",
      runId,
      at: Date.now(),
      code: "provider_error",
      message: message.slice(0, 200),
    });
    await recordAudit(db, {
      workspaceId: run.workspaceId,
      actor,
      action: "run.failed",
      target: "run",
      inputSummary: { agentSlug: agent.slug },
      result: "failed",
    });
    return run;
  }
}

export async function resumeRun(
  db: Db,
  runId: string,
  actor: string,
): Promise<typeof runs.$inferSelect> {
  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];
  if (!run) throw new RunError("not_found", "Run not found.");
  if (run.status !== "waiting_approval") return run;

  const checkpoint = run.checkpoint as
    | { toolSlug: string; action: string; scope: string; resourcePattern: string; risk: string; kind?: string }
    | null;
  const input = (run.input ?? {}) as { agentSlug?: string };
  const agent = input.agentSlug ? await getAgentDetail(db, input.agentSlug) : null;
  if (!agent || !checkpoint) throw new RunError("not_found", "Run checkpoint missing.");

  // Find the linked approval (latest pending/decided for this run).
  const approvalRows = await db
    .select()
    .from(approvals)
    .where(eq(approvals.runId, run.id))
    .orderBy(desc(approvals.createdAt))
    .limit(1);
  const approval = approvalRows[0];
  if (!approval || approval.state === "pending") return run; // still waiting

  // Approval must match the exact checkpoint it was meant to authorize.
  const details = (approval.details ?? {}) as Record<string, unknown>;
  const binds =
    details["scope"] === checkpoint.scope &&
    details["resourcePattern"] === checkpoint.resourcePattern &&
    details["action"] === checkpoint.action &&
    details["toolSlug"] === checkpoint.toolSlug &&
    (!checkpoint.kind || details["kind"] === checkpoint.kind);
  if (!binds) {
    let updated = await transition(db, run, "failed", { finishedAt: new Date() });
    await appendEvent(db, run.id, { type: "run.failed", runId: run.id, at: Date.now(), code: "approval_mismatch", message: "Approval did not match the pending action; nothing was executed." });
    updated = (await db.select().from(runs).where(eq(runs.id, run.id)))[0] ?? updated;
    return updated;
  }

  // Kill switch is enforced before executing any previously approved action.
  const wsRows = await db.select().from(workspaces).where(eq(workspaces.id, run.workspaceId));
  if (wsRows[0]?.killSwitchEnabled) {
    let updated = await transition(db, run, "failed", { finishedAt: new Date() });
    await appendEvent(db, run.id, { type: "run.failed", runId: run.id, at: Date.now(), code: "kill_switch_active", message: "Workspace kill switch is on — the approved action was not executed." });
    updated = (await db.select().from(runs).where(eq(runs.id, run.id)))[0] ?? updated;
    return updated;
  }

  if (approval.state === "denied" || approval.state === "expired" || (approval.state === "edited" && checkpoint.kind === "code_sandbox")) {
    let updated = await transition(db, run, "failed", { finishedAt: new Date() });
    await appendEvent(db, run.id, {
      type: "run.failed",
      runId: run.id,
      at: Date.now(),
      code: approval.state === "expired" ? "approval_expired" : "approval_denied",
      message: "Approval was not granted; the run stopped without acting.",
    });
    updated = (await db.select().from(runs).where(eq(runs.id, run.id)))[0] ?? updated;
    return updated;
  }

  // Approved/edited: run the approved step, then finish.
  let current = await transition(db, run, "running", { checkpoint: null });
  await appendEvent(db, current.id, {
    type: "approval.resolved",
    runId: current.id,
    at: Date.now(),
    approvalId: approval.id,
    decision: approval.state,
  });

  if (checkpoint.kind === "code_sandbox") {
    // Execute the approved code sandbox. Policy/kill switch were re-checked above.
    const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, agent.slug));
    const versionRows = agentRows[0]
      ? await db.select().from(agentVersions).where(and(eq(agentVersions.agentId, agentRows[0].id), eq(agentVersions.version, agent.version)))
      : [];
    const versionId = versionRows[0]?.id;
    const files = versionId ? await db.select().from(agentFiles).where(eq(agentFiles.agentVersionId, versionId)) : [];
    const entryCandidates = files.map((f) => f.path).filter((p) => p.startsWith("entrypoint/")).sort();
    const entrypoint = entryCandidates.find((p) => /\.(mjs|cjs|js)$/i.test(p)) ?? entryCandidates[0];
    if (!versionId || !entrypoint) {
      const failed = await transition(db, current, "failed", { finishedAt: new Date() });
      await appendEvent(db, failed.id, { type: "run.failed", runId: failed.id, at: Date.now(), code: "sandbox_not_configured", message: "Code agent entrypoint is missing." });
      return (await db.select().from(runs).where(eq(runs.id, failed.id)))[0] ?? failed;
    }
    try {
      const result = await runInWslSandbox({
        files: files.map((f) => ({ path: f.path, content: f.content })),
        entrypointPath: entrypoint,
        task: current.task,
        wallSeconds: 30,
      });
      if (result.status !== "completed") {
        const code = result.status === "timeout" ? "sandbox_timeout" : "sandbox_failed";
        const failed = await transition(db, current, "failed", { finishedAt: new Date() });
        await appendEvent(db, failed.id, { type: "run.failed", runId: failed.id, at: Date.now(), code, message: redactSecrets(result.stderr || "Sandbox execution failed.").slice(0, 200) });
        return (await db.select().from(runs).where(eq(runs.id, failed.id)))[0] ?? failed;
      }
      const costMinor = agent.pricing.amountMinor ?? 10;
      await appendEvent(db, current.id, { type: "output.delta", runId: current.id, at: Date.now(), text: redactSecrets(result.outputText).slice(0, 4000) });
      current = await transition(db, current, "completed", { finishedAt: new Date(), costMinor, output: { text: redactSecrets(result.outputText), providerKind: "wsl2-sandbox", toolExecuted: false, resumedAfterApproval: approval.state } });
      await appendEvent(db, current.id, { type: "run.completed", runId: current.id, at: Date.now(), totalCostMinor: costMinor, durationMs: 0 });
      return current;
    } catch (e) {
      const code = e instanceof SandboxUnavailableError ? "sandbox_unavailable" : "sandbox_failed";
      const failed = await transition(db, current, "failed", { finishedAt: new Date() });
      await appendEvent(db, failed.id, { type: "run.failed", runId: failed.id, at: Date.now(), code, message: redactSecrets(e instanceof Error ? e.message : "Sandbox execution failed.").slice(0, 200) });
      return (await db.select().from(runs).where(eq(runs.id, failed.id)))[0] ?? failed;
    }
  }

  await runToolStep(db, current, agent, actor, true, checkpoint);

  const output = (current.output ?? {}) as { text?: string };
  current = await transition(db, current, "completed", {
    finishedAt: new Date(),
    output: {
      text: output.text ?? `Finished after approval (${approval.state}).`,
      providerKind: "deterministic-fake",
      toolExecuted: true,
      resumedAfterApproval: approval.state,
    },
  });
  await appendEvent(db, current.id, {
    type: "run.completed",
    runId: current.id,
    at: Date.now(),
    totalCostMinor: current.costMinor,
    durationMs: 0,
  });
  return current;
}

export async function stopRun(
  db: Db,
  runId: string,
  actor: string,
): Promise<typeof runs.$inferSelect> {
  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];
  if (!run) throw new RunError("not_found", "Run not found.");
  if (isTerminal(run.status)) return run;
  const stopped = await transition(db, run, "stopped", { finishedAt: new Date() });
  await appendEvent(db, stopped.id, {
    type: "run.stopped",
    runId: stopped.id,
    at: Date.now(),
  });
  await recordAudit(db, {
    workspaceId: stopped.workspaceId,
    actor,
    action: "run.stopped",
    target: "run",
    result: "ok",
  });
  return stopped;
}

export async function listRuns(
  db: Db,
  workspaceId: string,
  status?: string,
): Promise<RunSummary[]> {
  const rows = status
    ? await db.select().from(runs).where(and(eq(runs.workspaceId, workspaceId), eq(runs.status, status as never))).orderBy(desc(runs.createdAt))
    : await db.select().from(runs).where(eq(runs.workspaceId, workspaceId)).orderBy(desc(runs.createdAt));
  const out: RunSummary[] = [];
  for (const r of rows) {
    const input = (r.input ?? {}) as { agentSlug?: string };
    let agentName = input.agentSlug ?? "Agent";
    if (input.agentSlug) {
      const a = await getAgentDetail(db, input.agentSlug);
      if (a) agentName = a.name;
    }
    out.push({
      id: r.id,
      agentSlug: input.agentSlug ?? "",
      agentName,
      taskTitle: r.task.slice(0, 80),
      status: r.status as RunSummary["status"],
      startedAt: (r.startedAt ?? r.createdAt).toISOString(),
      durationMs:
        r.startedAt && r.finishedAt ? r.finishedAt.getTime() - r.startedAt.getTime() : null,
      costMinor: r.costMinor,
    });
  }
  return out;
}

export async function getRunEvents(db: Db, runId: string) {
  const rows = await db
    .select()
    .from(runEvents)
    .where(eq(runEvents.runId, runId))
    .orderBy(asc(runEvents.seq));
  return rows.map((r) => r.payload as Record<string, unknown>);
}

export async function findRunAgent(db: Db, runId: string): Promise<string | null> {
  const rows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = rows[0];
  if (!run) return null;
  const input = (run.input ?? {}) as { agentSlug?: string };
  return input.agentSlug ?? null;
}
