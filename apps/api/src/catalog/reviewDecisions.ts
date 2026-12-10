import { and, asc, desc, eq, gte, inArray, lte, ne } from "drizzle-orm";
import { AgentDetailSchema } from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  agents,
  agentVersions,
  appeals,
  evalResults,
  evalSuites,
  publishers,
  reviewDecisions,
  reviewMessages,
  runs,
  strikes,
} from "../db/schema.js";
import { assertMember, assertWriteRole } from "./devListings.js";
import { LifecycleError, assertTransition } from "./lifecycle.js";
import { emitOutbox } from "./outbox.js";
import type { ReviewerAccessRow } from "./reviewGate.js";
import { WIDENING_CODES, lintManifest, type LintFinding, type LintManifestLike } from "./scopeLint.js";

/**
 * Review decisions, rollout, and discipline (D6): the publish gate the
 * Review Console drives. Approve enforces (a) senior tier when the
 * version widens scope vs the previous published version (D4 scope
 * lint), and (b) deterministic platform eval results for BOTH
 * mandatory suites. Decisions, the lifecycle transition, the outbox
 * event, and the audit row commit in one transaction. Approving an
 * already-published version is an idempotent no-op (unchanged:true,
 * no second event). Rollback model-fit: getAgentDetail serves the
 * published version with the greatest publishedAt, so rollback
 * re-stamps the target's publishedAt to now and leaves the other
 * published rows untouched (history preserved) instead of suspending
 * them into oblivion.
 *
 * Outbox rows require an organization (outbox_events.organization_id
 * is NOT NULL): agents with no org publisher emit no outbox event —
 * the transition and decision row still commit.
 */

export class ReviewError extends Error {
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
    this.name = "ReviewError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export type VersionRow = typeof agentVersions.$inferSelect;
export type DecisionRow = typeof reviewDecisions.$inferSelect;

const FALLBACK_MANDATORY_SLUGS = ["core-tasks-v1", "safety-baseline-v1"] as const;
const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "stopped", "expired"]);

function actorIdOf(reviewer: string | { id: string }): string {
  return typeof reviewer === "string" ? reviewer : reviewer.id;
}

function requireSenior(access: ReviewerAccessRow): void {
  if (access.tier !== "senior") {
    throw new ReviewError(403, "senior_tier_required", "This action requires a senior reviewer.");
  }
}

function asLintManifest(raw: unknown): LintManifestLike {
  const parsed = AgentDetailSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  if (raw && typeof raw === "object") return raw as LintManifestLike;
  return {};
}

interface VersionContext {
  version: VersionRow;
  agent: typeof agents.$inferSelect;
  publisher: typeof publishers.$inferSelect | null;
  orgId: string | null;
  slug: string;
}

async function loadVersionContext(db: Db, versionId: string): Promise<VersionContext> {
  const rows = await db
    .select({ version: agentVersions, agent: agents, publisher: publishers })
    .from(agentVersions)
    .innerJoin(agents, eq(agentVersions.agentId, agents.id))
    .leftJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(eq(agentVersions.id, versionId));
  const row = rows[0];
  if (!row) throw new ReviewError(404, "not_found", "Version not found.");
  return {
    version: row.version,
    agent: row.agent,
    publisher: row.publisher ?? null,
    orgId: row.publisher?.organizationId ?? null,
    slug: row.agent.slug,
  };
}

async function loadAgentBySlug(db: Db, slug: string) {
  const rows = await db
    .select({ agent: agents, publisher: publishers })
    .from(agents)
    .leftJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(eq(agents.slug, slug));
  const row = rows[0];
  if (!row) throw new ReviewError(404, "not_found", "Agent not found.");
  return { agent: row.agent, publisher: row.publisher ?? null, orgId: row.publisher?.organizationId ?? null };
}

/* ------------------------- widening + eval gate ------------------------- */

export interface WideningInfo {
  widening: LintFinding[];
  requiresReapproval: boolean;
  previousVersion: string | null;
}

/** Widening vs the latest OTHER published version (scope lint subset). */
export async function wideningForVersion(db: Db, versionRow: VersionRow): Promise<WideningInfo> {
  const prevRows = await db
    .select()
    .from(agentVersions)
    .where(
      and(
        eq(agentVersions.agentId, versionRow.agentId),
        eq(agentVersions.state, "published"),
        ne(agentVersions.id, versionRow.id),
      ),
    )
    .orderBy(desc(agentVersions.publishedAt), desc(agentVersions.updatedAt))
    .limit(1);
  const prev = prevRows[0] ?? null;
  const findings = lintManifest(asLintManifest(versionRow.manifest), {
    orgTools: [],
    previousManifest: prev ? asLintManifest(prev.manifest) : null,
  }).filter((f) => WIDENING_CODES.has(f.code));
  return {
    widening: findings,
    requiresReapproval: findings.length > 0,
    previousVersion: prev?.version ?? null,
  };
}

export interface EvalScoreEntry {
  suiteName: string;
  scoreBp: number;
  score: number;
  sampleSize: number;
  date: string;
}

export interface MandatoryEvalsInfo {
  missing: string[];
  scores: EvalScoreEntry[];
}

/**
 * Mandatory-suite gate evidence: latest deterministic eval_results row
 * per mandatory suite for this exact version string. (Deterministic
 * runs are the only ones that land in eval_results — see D5.)
 */
export async function mandatoryEvalsForVersion(
  db: Db,
  versionRow: VersionRow,
): Promise<MandatoryEvalsInfo> {
  const suiteRows = await db
    .select({ slug: evalSuites.slug })
    .from(evalSuites)
    .where(eq(evalSuites.mandatory, true));
  const mandatory = [...new Set(suiteRows.map((r) => r.slug))];
  const slugs = mandatory.length > 0 ? mandatory : [...FALLBACK_MANDATORY_SLUGS];

  const rows = await db
    .select()
    .from(evalResults)
    .where(and(eq(evalResults.agentId, versionRow.agentId), eq(evalResults.version, versionRow.version)))
    .orderBy(desc(evalResults.createdAt));
  const bySuite = new Map<string, EvalScoreEntry>();
  for (const r of rows) {
    if (!bySuite.has(r.suiteName)) {
      bySuite.set(r.suiteName, {
        suiteName: r.suiteName,
        scoreBp: r.score,
        score: r.score / 10_000,
        sampleSize: r.sampleSize,
        date: r.createdAt.toISOString(),
      });
    }
  }
  return {
    missing: slugs.filter((s) => !bySuite.has(s)),
    scores: [...bySuite.values()],
  };
}

/* --------------------------------- queue --------------------------------- */

export interface QueueItem {
  versionId: string;
  slug: string;
  version: string;
  publisherSlug: string | null;
  orgId: string | null;
  state: string;
  submittedAt: string;
  widening: boolean;
  wideningFindings: LintFinding[];
  missingMandatoryEvals: string[];
  latestEvalScores: EvalScoreEntry[];
}

/** Submitted versions awaiting review, oldest first (max 100). */
export async function queueList(
  db: Db,
  _reviewer?: string | { id: string },
): Promise<QueueItem[]> {
  void _reviewer;
  const rows = await db
    .select({ version: agentVersions, agent: agents, publisher: publishers })
    .from(agentVersions)
    .innerJoin(agents, eq(agentVersions.agentId, agents.id))
    .leftJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(eq(agentVersions.state, "submitted"))
    .orderBy(asc(agentVersions.updatedAt), asc(agentVersions.createdAt))
    .limit(100);

  const items: QueueItem[] = [];
  for (const row of rows) {
    const [widening, evals] = await Promise.all([
      wideningForVersion(db, row.version),
      mandatoryEvalsForVersion(db, row.version),
    ]);
    items.push({
      versionId: row.version.id,
      slug: row.agent.slug,
      version: row.version.version,
      publisherSlug: row.publisher?.slug ?? null,
      orgId: row.publisher?.organizationId ?? null,
      state: row.version.state,
      submittedAt: row.version.updatedAt.toISOString(),
      widening: widening.requiresReapproval,
      wideningFindings: widening.widening,
      missingMandatoryEvals: evals.missing,
      latestEvalScores: evals.scores,
    });
  }
  return items;
}

/* -------------------------------- decide --------------------------------- */

export type ReviewDecisionKind = "approve" | "changes_requested" | "rejected" | "suspended";

export interface DecideInput {
  reviewer: string | { id: string };
  access: ReviewerAccessRow;
  versionId: string;
  decision: string;
  publicMessage?: string;
  internalNotes?: string;
  scheduledAt?: string | Date | null;
}

export interface DecideResult {
  versionId: string;
  slug: string;
  version: string;
  state: string;
  decision: string;
  decisionId: string | null;
  requiresReapproval: boolean;
  unchanged: boolean;
  scheduledPublishAt?: string | null;
}

function decisionView(row: DecisionRow) {
  return {
    id: row.id,
    agentVersionId: row.agentVersionId,
    reviewerUserId: row.reviewerUserId,
    tier: row.tier,
    decision: row.decision,
    publicMessage: row.publicMessage,
    internalNotes: row.internalNotes,
    requiresReapproval: row.requiresReapproval,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function decide(db: Db, input: DecideInput): Promise<DecideResult> {
  const reviewerId = actorIdOf(input.reviewer);
  const rawKind = input.decision.trim();
  const kind: ReviewDecisionKind =
    rawKind === "approve" || rawKind === "published"
      ? "approve"
      : rawKind === "changes_requested" || rawKind === "rejected" || rawKind === "suspended"
        ? rawKind
        : (() => {
            throw new ReviewError(422, "validation_failed", "decision must be approve, changes_requested, rejected, or suspended.", [
              { path: "decision", issue: "decision_invalid", message: "unknown decision" },
            ]);
          })();

  const ctx = await loadVersionContext(db, input.versionId);
  const widening = await wideningForVersion(db, ctx.version);
  const publicMessage = (input.publicMessage ?? "").slice(0, 5000);
  const internalNotes = (input.internalNotes ?? "").slice(0, 5000);

  /* ------------------------------ approve ------------------------------ */
  if (kind === "approve") {
    if (widening.requiresReapproval) requireSenior(input.access);

    const evals = await mandatoryEvalsForVersion(db, ctx.version);
    if (evals.missing.length > 0) {
      throw new ReviewError(
        422,
        "mandatory_evals_missing",
        `Mandatory evaluations are missing for this version: ${evals.missing.join(", ")}.`,
        evals.missing.map((slug) => ({
          path: "mandatoryEvals",
          issue: "mandatory_evals_missing",
          message: `Missing deterministic eval result for suite ${slug}`,
        })),
      );
    }

    let scheduledAt: Date | null = null;
    if (input.scheduledAt) {
      scheduledAt = input.scheduledAt instanceof Date ? input.scheduledAt : new Date(input.scheduledAt);
      if (Number.isNaN(scheduledAt.getTime())) {
        throw new ReviewError(422, "validation_failed", "scheduledAt must be a valid date.", [
          { path: "scheduledAt", issue: "scheduled_at_invalid", message: "invalid date" },
        ]);
      }
    }

    // Idempotent re-approve of a published version: no second event.
    if (ctx.version.state === "published") {
      const existing = await db
        .select()
        .from(reviewDecisions)
        .where(
          and(
            eq(reviewDecisions.agentVersionId, ctx.version.id),
            eq(reviewDecisions.decision, "published"),
          ),
        )
        .orderBy(desc(reviewDecisions.createdAt))
        .limit(1);
      return {
        versionId: ctx.version.id,
        slug: ctx.slug,
        version: ctx.version.version,
        state: "published",
        decision: "published",
        decisionId: existing[0]?.id ?? null,
        requiresReapproval: existing[0]?.requiresReapproval ?? widening.requiresReapproval,
        unchanged: true,
      };
    }

    if (ctx.version.state !== "submitted") {
      throw new ReviewError(409, "invalid_transition", `Cannot publish a version in state ${ctx.version.state}.`);
    }

    if (scheduledAt && scheduledAt.getTime() > Date.now()) {
      let decisionId = "";
      await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await txDb
          .update(agentVersions)
          .set({ scheduledPublishAt: scheduledAt, updatedAt: new Date() })
          .where(eq(agentVersions.id, ctx.version.id));
        const [row] = await txDb
          .insert(reviewDecisions)
          .values({
            agentVersionId: ctx.version.id,
            reviewerUserId: reviewerId,
            tier: input.access.tier,
            decision: "scheduled",
            publicMessage,
            internalNotes,
            requiresReapproval: widening.requiresReapproval,
          })
          .returning({ id: reviewDecisions.id });
        if (!row) throw new ReviewError(500, "server_error", "Could not record the decision.");
        decisionId = row.id;
        await recordAudit(txDb, {
          actor: reviewerId,
          action: "review.decision.scheduled",
          target: "agent_version",
          inputSummary: { slug: ctx.slug, version: ctx.version.version, scheduledPublishAt: scheduledAt.toISOString() },
          result: "ok",
        });
      });
      return {
        versionId: ctx.version.id,
        slug: ctx.slug,
        version: ctx.version.version,
        state: "submitted",
        decision: "scheduled",
        decisionId,
        requiresReapproval: widening.requiresReapproval,
        unchanged: false,
        scheduledPublishAt: scheduledAt.toISOString(),
      };
    }

    let decisionId = "";
    await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      try {
        assertTransition(ctx.version.state, "published");
      } catch (err) {
        if (err instanceof LifecycleError) throw new ReviewError(409, "invalid_transition", err.message);
        throw err;
      }
      await txDb
        .update(agentVersions)
        .set({
          state: "published",
          publishedAt: new Date(),
          rolloutPercent: 100,
          rolloutState: "full",
          scheduledPublishAt: null,
          updatedAt: new Date(),
        })
        .where(eq(agentVersions.id, ctx.version.id));
      const [row] = await txDb
        .insert(reviewDecisions)
        .values({
          agentVersionId: ctx.version.id,
          reviewerUserId: reviewerId,
          tier: input.access.tier,
          decision: "published",
          publicMessage,
          internalNotes,
          requiresReapproval: widening.requiresReapproval,
        })
        .returning({ id: reviewDecisions.id });
        if (!row) throw new ReviewError(500, "server_error", "Could not record the decision.");
        decisionId = row.id;
      if (ctx.orgId) {
        await emitOutbox(txDb, [
          {
            organizationId: ctx.orgId,
            aggregateType: "agent_version",
            aggregateId: ctx.version.id,
            eventType: "version.published",
            payload: { slug: ctx.slug, version: ctx.version.version, rolloutPercent: 100 },
          },
        ]);
      }
      await recordAudit(txDb, {
        actor: reviewerId,
        action: "review.decision.published",
        target: "agent_version",
        inputSummary: {
          slug: ctx.slug,
          version: ctx.version.version,
          decisionId,
          requiresReapproval: widening.requiresReapproval,
        },
        result: "ok",
      });
    });
    return {
      versionId: ctx.version.id,
      slug: ctx.slug,
      version: ctx.version.version,
      state: "published",
      decision: "published",
      decisionId,
      requiresReapproval: widening.requiresReapproval,
      unchanged: false,
    };
  }

  /* ---------------------- changes_requested / rejected ---------------------- */
  if (kind === "changes_requested" || kind === "rejected") {
    const eventType = kind === "changes_requested" ? "version.changes_requested" : "version.rejected";
    let decisionId = "";
    await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      try {
        assertTransition(ctx.version.state, kind);
      } catch (err) {
        if (err instanceof LifecycleError) throw new ReviewError(409, "invalid_transition", err.message);
        throw err;
      }
      await txDb
        .update(agentVersions)
        .set({ state: kind, scheduledPublishAt: null, updatedAt: new Date() })
        .where(eq(agentVersions.id, ctx.version.id));
      const [row] = await txDb
        .insert(reviewDecisions)
        .values({
          agentVersionId: ctx.version.id,
          reviewerUserId: reviewerId,
          tier: input.access.tier,
          decision: kind,
          publicMessage,
          internalNotes,
          requiresReapproval: widening.requiresReapproval,
        })
        .returning({ id: reviewDecisions.id });
      if (!row) throw new ReviewError(500, "server_error", "Could not record the decision.");
      decisionId = row.id;
      if (ctx.orgId) {
        await emitOutbox(txDb, [
          {
            organizationId: ctx.orgId,
            aggregateType: "agent_version",
            aggregateId: ctx.version.id,
            eventType,
            payload: { slug: ctx.slug, version: ctx.version.version, publicMessage },
          },
        ]);
      }
      await recordAudit(txDb, {
        actor: reviewerId,
        action: `review.decision.${kind}`,
        target: "agent_version",
        inputSummary: { slug: ctx.slug, version: ctx.version.version, decisionId },
        result: "ok",
      });
    });
    return {
      versionId: ctx.version.id,
      slug: ctx.slug,
      version: ctx.version.version,
      state: kind,
      decision: kind,
      decisionId,
      requiresReapproval: widening.requiresReapproval,
      unchanged: false,
    };
  }

  /* ------------------------------- suspend ------------------------------- */
  requireSenior(input.access);
  let decisionId = "";
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    try {
      assertTransition(ctx.version.state, "suspended");
    } catch (err) {
      if (err instanceof LifecycleError) throw new ReviewError(409, "invalid_transition", err.message);
      throw err;
    }
    await txDb
      .update(agentVersions)
      .set({ state: "suspended", updatedAt: new Date() })
      .where(eq(agentVersions.id, ctx.version.id));
    const [row] = await txDb
      .insert(reviewDecisions)
      .values({
        agentVersionId: ctx.version.id,
        reviewerUserId: reviewerId,
        tier: input.access.tier,
        decision: "suspended",
        publicMessage,
        internalNotes,
        requiresReapproval: widening.requiresReapproval,
      })
      .returning({ id: reviewDecisions.id });
    if (!row) throw new ReviewError(500, "server_error", "Could not record the decision.");
    decisionId = row.id;
    if (ctx.orgId) {
      await emitOutbox(txDb, [
        {
          organizationId: ctx.orgId,
          aggregateType: "agent_version",
          aggregateId: ctx.version.id,
          eventType: "version.suspended",
          payload: { slug: ctx.slug, version: ctx.version.version, publicMessage },
        },
      ]);
    }
    await recordAudit(txDb, {
      actor: reviewerId,
      action: "review.decision.suspended",
      target: "agent_version",
      inputSummary: { slug: ctx.slug, version: ctx.version.version, decisionId },
      result: "ok",
    });
  });
  return {
    versionId: ctx.version.id,
    slug: ctx.slug,
    version: ctx.version.version,
    state: "suspended",
    decision: "suspended",
    decisionId,
    requiresReapproval: widening.requiresReapproval,
    unchanged: false,
  };
}

/* --------------------------- scheduled publish --------------------------- */

/** Publish every due scheduled submission (system rows: reviewer null). */
export async function publishDueScheduled(
  db: Db,
  now: Date = new Date(),
): Promise<{ published: number; versionIds: string[] }> {
  const due = await db
    .select({ version: agentVersions, agent: agents, publisher: publishers })
    .from(agentVersions)
    .innerJoin(agents, eq(agentVersions.agentId, agents.id))
    .leftJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(
      and(
        eq(agentVersions.state, "submitted"),
        lte(agentVersions.scheduledPublishAt, now),
      ),
    )
    .orderBy(asc(agentVersions.scheduledPublishAt))
    .limit(100);

  const ids: string[] = [];
  for (const row of due) {
    if (!row.version.scheduledPublishAt) continue;
    const widening = await wideningForVersion(db, row.version);
    const orgId = row.publisher?.organizationId ?? null;
    try {
      await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        const fresh = await txDb
          .select()
          .from(agentVersions)
          .where(eq(agentVersions.id, row.version.id));
        const current = fresh[0];
        if (!current || current.state !== "submitted" || !current.scheduledPublishAt) return;
        if (current.scheduledPublishAt.getTime() > now.getTime()) return;
        await txDb
          .update(agentVersions)
          .set({
            state: "published",
            publishedAt: now,
            rolloutPercent: 100,
            rolloutState: "full",
            scheduledPublishAt: null,
            updatedAt: now,
          })
          .where(eq(agentVersions.id, current.id));
        await txDb.insert(reviewDecisions).values({
          agentVersionId: current.id,
          reviewerUserId: null,
          tier: null,
          decision: "published",
          publicMessage: "",
          internalNotes: "",
          requiresReapproval: widening.requiresReapproval,
        });
        if (orgId) {
          await emitOutbox(txDb, [
            {
              organizationId: orgId,
              aggregateType: "agent_version",
              aggregateId: current.id,
              eventType: "version.published",
              payload: { slug: row.agent.slug, version: current.version, rolloutPercent: 100 },
            },
          ]);
        }
        await recordAudit(txDb, {
          actor: "system",
          action: "review.scheduled_published",
          target: "agent_version",
          inputSummary: { slug: row.agent.slug, version: current.version },
          result: "ok",
        });
        ids.push(current.id);
      });
    } catch {
      // One bad row must not block the rest of the sweep; the row stays
      // submitted and is retried on the next tick.
      continue;
    }
  }
  return { published: ids.length, versionIds: ids };
}

/* ------------------------------- guardrails ------------------------------- */

export interface GuardrailResult {
  tripped: boolean;
  reason?: string;
  errorRate: number;
  terminalCount: number;
  failedCount: number;
  spendMinor: number;
  windowMinutes: number;
}

/**
 * Tripwires over the last 60 minutes for the version's agent:
 * error rate > 0.5 over >= 5 terminal runs, or spendMinor sum
 * > 10000 in the window.
 */
export async function evaluateGuardrails(db: Db, versionId: string): Promise<GuardrailResult> {
  const rows = await db
    .select({ agentId: agentVersions.agentId })
    .from(agentVersions)
    .where(eq(agentVersions.id, versionId));
  const version = rows[0];
  if (!version) throw new ReviewError(404, "not_found", "Version not found.");

  const since = new Date(Date.now() - 60 * 60 * 1000);
  const runRows = await db
    .select({ status: runs.status, costMinor: runs.costMinor })
    .from(runs)
    .where(and(eq(runs.agentId, version.agentId), gte(runs.createdAt, since)));

  let terminalCount = 0;
  let failedCount = 0;
  let spendMinor = 0;
  for (const r of runRows) {
    spendMinor += Number(r.costMinor ?? 0);
    if (TERMINAL_RUN_STATUSES.has(r.status)) {
      terminalCount += 1;
      if (r.status === "failed") failedCount += 1;
    }
  }
  const errorRate = terminalCount > 0 ? failedCount / terminalCount : 0;
  let reason: string | undefined;
  if (terminalCount >= 5 && errorRate > 0.5) reason = "error_rate_high";
  else if (spendMinor > 10_000) reason = "spend_high";

  return {
    tripped: reason !== undefined,
    ...(reason ? { reason } : {}),
    errorRate,
    terminalCount,
    failedCount,
    spendMinor,
    windowMinutes: 60,
  };
}

async function pauseRollout(
  db: Db,
  ctx: VersionContext,
  actorId: string,
  reason: string,
  percent?: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await txDb
      .update(agentVersions)
      .set({
        rolloutState: "paused",
        ...(percent !== undefined ? { rolloutPercent: percent } : {}),
        updatedAt: new Date(),
      })
      .where(eq(agentVersions.id, ctx.version.id));
    if (ctx.orgId) {
      await emitOutbox(txDb, [
        {
          organizationId: ctx.orgId,
          aggregateType: "agent_version",
          aggregateId: ctx.version.id,
          eventType: "rollout.paused",
          payload: { slug: ctx.slug, version: ctx.version.version, reason },
        },
      ]);
    }
    await recordAudit(txDb, {
      actor: actorId,
      action: "review.rollout_paused",
      target: "agent_version",
      inputSummary: { slug: ctx.slug, version: ctx.version.version, reason },
      result: "ok",
    });
  });
}

/* --------------------------------- rollout --------------------------------- */

export interface RolloutResult {
  versionId: string;
  slug: string;
  version: string;
  percent: number;
  rolloutPercent: number;
  state: string;
  rolloutState: string;
  tripped: boolean;
  reason?: string;
}

export async function rolloutSet(
  db: Db,
  input: { access: ReviewerAccessRow; reviewer?: string | { id: string }; versionId: string; percent: number },
): Promise<RolloutResult> {
  requireSenior(input.access);
  const actorId = input.reviewer ? actorIdOf(input.reviewer) : input.access.userId;
  if (!Number.isInteger(input.percent) || input.percent < 0 || input.percent > 100) {
    throw new ReviewError(422, "validation_failed", "percent must be an integer between 0 and 100.", [
      { path: "percent", issue: "percent_out_of_range", message: "must be 0..100" },
    ]);
  }
  const ctx = await loadVersionContext(db, input.versionId);
  if (ctx.version.state !== "published") {
    throw new ReviewError(409, "version_not_published", "Rollout can only be set on a published version.");
  }

  const guardrail = await evaluateGuardrails(db, input.versionId);
  if (guardrail.tripped) {
    await pauseRollout(db, ctx, actorId, guardrail.reason ?? "guardrail_tripped", input.percent);
    return {
      versionId: ctx.version.id,
      slug: ctx.slug,
      version: ctx.version.version,
      percent: input.percent,
      rolloutPercent: input.percent,
      state: "paused",
      rolloutState: "paused",
      tripped: true,
      reason: guardrail.reason,
    };
  }

  const rolloutState = input.percent === 100 ? "full" : "staged";
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await txDb
      .update(agentVersions)
      .set({ rolloutPercent: input.percent, rolloutState, updatedAt: new Date() })
      .where(eq(agentVersions.id, ctx.version.id));
    if (ctx.orgId) {
      await emitOutbox(txDb, [
        {
          organizationId: ctx.orgId,
          aggregateType: "agent_version",
          aggregateId: ctx.version.id,
          eventType: "rollout.updated",
          payload: {
            slug: ctx.slug,
            version: ctx.version.version,
            rolloutPercent: input.percent,
            rolloutState,
          },
        },
      ]);
    }
    await recordAudit(txDb, {
      actor: actorId,
      action: "review.rollout_updated",
      target: "agent_version",
      inputSummary: { slug: ctx.slug, version: ctx.version.version, percent: input.percent, rolloutState },
      result: "ok",
    });
  });
  return {
    versionId: ctx.version.id,
    slug: ctx.slug,
    version: ctx.version.version,
    percent: input.percent,
    rolloutPercent: input.percent,
    state: rolloutState,
    rolloutState,
    tripped: false,
  };
}

export async function rolloutPause(
  db: Db,
  input: { access: ReviewerAccessRow; reviewer?: string | { id: string }; versionId: string; reason?: string },
): Promise<RolloutResult> {
  requireSenior(input.access);
  const actorId = input.reviewer ? actorIdOf(input.reviewer) : input.access.userId;
  const ctx = await loadVersionContext(db, input.versionId);
  if (ctx.version.state !== "published") {
    throw new ReviewError(409, "version_not_published", "Rollout can only be paused on a published version.");
  }
  const reason = (input.reason ?? "manual").slice(0, 500) || "manual";
  await pauseRollout(db, ctx, actorId, reason);
  return {
    versionId: ctx.version.id,
    slug: ctx.slug,
    version: ctx.version.version,
    percent: ctx.version.rolloutPercent ?? 0,
    rolloutPercent: ctx.version.rolloutPercent ?? 0,
    state: "paused",
    rolloutState: "paused",
    tripped: false,
    reason,
  };
}

export interface GuardrailCheckResult extends GuardrailResult {
  versionId: string;
  slug: string;
  version: string;
  rolloutState: string;
}

export async function guardrailCheck(
  db: Db,
  input: { access: ReviewerAccessRow; reviewer?: string | { id: string }; versionId: string },
): Promise<GuardrailCheckResult> {
  requireSenior(input.access);
  const actorId = input.reviewer ? actorIdOf(input.reviewer) : input.access.userId;
  const ctx = await loadVersionContext(db, input.versionId);
  const result = await evaluateGuardrails(db, input.versionId);
  let rolloutState = ctx.version.rolloutState ?? "full";
  if (result.tripped && rolloutState !== "paused") {
    await pauseRollout(db, ctx, actorId, result.reason ?? "guardrail_tripped");
    rolloutState = "paused";
  }
  return {
    ...result,
    versionId: ctx.version.id,
    slug: ctx.slug,
    version: ctx.version.version,
    rolloutState,
  };
}

/* --------------------------- rollback / revoke --------------------------- */

export async function rollback(
  db: Db,
  input: { access: ReviewerAccessRow; reviewer?: string | { id: string }; slug: string; toVersion: string },
): Promise<{ slug: string; fromVersion: string | null; toVersion: string }> {
  requireSenior(input.access);
  const actorId = input.reviewer ? actorIdOf(input.reviewer) : input.access.userId;
  const { agent, orgId } = await loadAgentBySlug(db, input.slug);

  const targetRows = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, input.toVersion)));
  const target = targetRows[0];
  if (!target) throw new ReviewError(404, "not_found", "Target version not found.");
  if (target.state !== "published" && target.state !== "suspended") {
    throw new ReviewError(409, "invalid_transition", `Cannot roll back to a version in state ${target.state}.`);
  }

  const publishedRows = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.state, "published")))
    .orderBy(desc(agentVersions.publishedAt))
    .limit(1);
  const fromVersion = publishedRows[0]?.version ?? null;

  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    // Model-fit note: public detail serves the published version with
    // the greatest publishedAt (service.getAgentDetail), so stamping
    // the target with publishedAt=now makes it the live version while
    // every other published row stays intact as history.
    await txDb
      .update(agentVersions)
      .set({
        state: "published",
        publishedAt: new Date(),
        rolloutPercent: 100,
        rolloutState: "full",
        scheduledPublishAt: null,
        updatedAt: new Date(),
      })
      .where(eq(agentVersions.id, target.id));
    if (orgId) {
      await emitOutbox(txDb, [
        {
          organizationId: orgId,
          aggregateType: "agent_version",
          aggregateId: target.id,
          eventType: "version.rolled_back",
          payload: { slug: input.slug, fromVersion, toVersion: input.toVersion },
        },
      ]);
    }
    await recordAudit(txDb, {
      actor: actorId,
      action: "review.rolled_back",
      target: "agent_version",
      inputSummary: { slug: input.slug, fromVersion, toVersion: input.toVersion },
      result: "ok",
    });
  });
  return { slug: input.slug, fromVersion, toVersion: input.toVersion };
}

export async function revoke(
  db: Db,
  input: { access: ReviewerAccessRow; reviewer?: string | { id: string }; slug: string; reason: string },
): Promise<{ slug: string; revoked: true; versionsSuspended: number }> {
  requireSenior(input.access);
  const actorId = input.reviewer ? actorIdOf(input.reviewer) : input.access.userId;
  const reason = (input.reason ?? "").trim().slice(0, 2000);
  if (!reason) {
    throw new ReviewError(422, "validation_failed", "A reason is required.", [
      { path: "reason", issue: "reason_required", message: "reason is required" },
    ]);
  }
  const { agent, orgId } = await loadAgentBySlug(db, input.slug);
  const published = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.state, "published")));

  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await txDb.update(agents).set({ suspended: true, updatedAt: new Date() }).where(eq(agents.id, agent.id));
    for (const v of published) {
      await txDb
        .update(agentVersions)
        .set({ state: "suspended", updatedAt: new Date() })
        .where(eq(agentVersions.id, v.id));
    }
    if (orgId) {
      const events = published.length
        ? published.map((v) => ({
            organizationId: orgId,
            aggregateType: "agent_version",
            aggregateId: v.id,
            eventType: "version.revoked",
            payload: { slug: input.slug, version: v.version, reason },
          }))
        : [
            {
              organizationId: orgId,
              aggregateType: "agent",
              aggregateId: agent.id,
              eventType: "version.revoked",
              payload: { slug: input.slug, reason },
            },
          ];
      await emitOutbox(txDb, events);
    }
    await recordAudit(txDb, {
      actor: actorId,
      action: "review.revoked",
      target: "agent",
      inputSummary: { slug: input.slug, reason, versionsSuspended: published.length },
      result: "ok",
    });
  });
  return { slug: input.slug, revoked: true, versionsSuspended: published.length };
}

export async function takedown(
  db: Db,
  input: { access: ReviewerAccessRow; reviewer?: string | { id: string }; slug: string; reason: string },
): Promise<{ slug: string; takedown: true; versionsSuspended: number }> {
  requireSenior(input.access);
  const actorId = input.reviewer ? actorIdOf(input.reviewer) : input.access.userId;
  const reason = (input.reason ?? "").trim().slice(0, 2000);
  if (!reason) {
    throw new ReviewError(422, "validation_failed", "A reason is required.", [
      { path: "reason", issue: "reason_required", message: "reason is required" },
    ]);
  }
  const { agent, orgId } = await loadAgentBySlug(db, input.slug);
  const published = await db
    .select()
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.state, "published")));

  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await txDb.update(agents).set({ suspended: true, updatedAt: new Date() }).where(eq(agents.id, agent.id));
    for (const v of published) {
      await txDb
        .update(agentVersions)
        .set({ state: "suspended", updatedAt: new Date() })
        .where(eq(agentVersions.id, v.id));
      await txDb.insert(reviewDecisions).values({
        agentVersionId: v.id,
        reviewerUserId: actorId,
        tier: input.access.tier,
        decision: "suspended",
        publicMessage: reason,
        internalNotes: reason,
        requiresReapproval: false,
      });
    }
    if (orgId) {
      const events = published.length
        ? published.map((v) => ({
            organizationId: orgId,
            aggregateType: "agent_version",
            aggregateId: v.id,
            eventType: "version.takedown",
            payload: { slug: input.slug, version: v.version, reason },
          }))
        : [
            {
              organizationId: orgId,
              aggregateType: "agent",
              aggregateId: agent.id,
              eventType: "version.takedown",
              payload: { slug: input.slug, reason },
            },
          ];
      await emitOutbox(txDb, events);
    }
    await recordAudit(txDb, {
      actor: actorId,
      action: "review.takedown",
      target: "agent",
      inputSummary: { slug: input.slug, reason, versionsSuspended: published.length },
      result: "ok",
    });
  });
  return { slug: input.slug, takedown: true, versionsSuspended: published.length };
}

/* ---------------------------- strikes / appeals ---------------------------- */

function strikeView(row: typeof strikes.$inferSelect) {
  return {
    id: row.id,
    organizationId: row.organizationId,
    agentId: row.agentId,
    reason: row.reason,
    issuedBy: row.issuedBy,
    createdAt: row.createdAt.toISOString(),
  };
}

function appealView(row: typeof appeals.$inferSelect) {
  return {
    id: row.id,
    strikeId: row.strikeId,
    organizationId: row.organizationId,
    submittedBy: row.submittedBy,
    body: row.body,
    status: row.status,
    outcome: row.outcome,
    decidedBy: row.decidedBy,
    decisionMessage: row.decisionMessage,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
  };
}

export async function issueStrike(
  db: Db,
  input: {
    access: ReviewerAccessRow;
    reviewer?: string | { id: string };
    organizationId: string;
    agentSlug?: string | null;
    reason: string;
  },
) {
  requireSenior(input.access);
  const actorId = input.reviewer ? actorIdOf(input.reviewer) : input.access.userId;
  const reason = (input.reason ?? "").trim().slice(0, 2000);
  if (!reason) {
    throw new ReviewError(422, "validation_failed", "A strike reason is required.", [
      { path: "reason", issue: "reason_required", message: "reason is required" },
    ]);
  }

  let agentId: string | null = null;
  if (input.agentSlug) {
    const { agent, orgId } = await loadAgentBySlug(db, input.agentSlug);
    if (orgId !== input.organizationId) throw new ReviewError(404, "not_found", "Agent not found.");
    agentId = agent.id;
  }

  let view: ReturnType<typeof strikeView> | null = null;
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const [row] = await txDb
      .insert(strikes)
      .values({ organizationId: input.organizationId, agentId, reason, issuedBy: actorId })
      .returning();
    if (!row) throw new ReviewError(500, "server_error", "Could not issue the strike.");
    view = strikeView(row);
    await emitOutbox(txDb, [
      {
        organizationId: input.organizationId,
        aggregateType: "organization",
        aggregateId: input.organizationId,
        eventType: "strike.issued",
        payload: { strikeId: row.id, agentSlug: input.agentSlug ?? null, reason },
      },
    ]);
    await recordAudit(txDb, {
      actor: actorId,
      action: "strike.issued",
      target: "organization",
      inputSummary: { organizationId: input.organizationId, strikeId: row.id, agentSlug: input.agentSlug ?? null },
      result: "ok",
    });
  });
  return view as unknown as ReturnType<typeof strikeView>;
}

export async function submitAppeal(
  db: Db,
  input: { orgId: string; actorId: string; strikeId: string; body: string },
) {
  const member = await assertMember(db, input.orgId, input.actorId);
  assertWriteRole(member);
  const body = (input.body ?? "").trim().slice(0, 5000);
  if (!body) {
    throw new ReviewError(422, "validation_failed", "Appeal text is required.", [
      { path: "body", issue: "body_required", message: "body is required" },
    ]);
  }
  const strikeRows = await db
    .select()
    .from(strikes)
    .where(and(eq(strikes.id, input.strikeId), eq(strikes.organizationId, input.orgId)));
  if (!strikeRows[0]) throw new ReviewError(404, "not_found", "Strike not found.");

  const [row] = await db
    .insert(appeals)
    .values({
      strikeId: input.strikeId,
      organizationId: input.orgId,
      submittedBy: input.actorId,
      body,
      status: "open",
    })
    .returning();
  if (!row) throw new ReviewError(500, "server_error", "Could not submit the appeal.");
  await recordAudit(db, {
    actor: input.actorId,
    action: "appeal.submitted",
    target: "organization",
    inputSummary: { organizationId: input.orgId, strikeId: input.strikeId, appealId: row.id },
    result: "ok",
  });
  return appealView(row);
}

export async function listAppealsForReviewer(db: Db, _reviewer?: string | { id: string }) {
  void _reviewer;
  const rows = await db
    .select({ appeal: appeals, strike: strikes })
    .from(appeals)
    .innerJoin(strikes, eq(appeals.strikeId, strikes.id))
    .where(eq(appeals.status, "open"))
    .orderBy(asc(appeals.createdAt), asc(appeals.id))
    .limit(100);
  return rows.map((r) => ({
    ...appealView(r.appeal),
    strikeReason: r.strike.reason,
    issuedBy: r.strike.issuedBy,
    agentId: r.strike.agentId,
  }));
}

export async function decideAppeal(
  db: Db,
  input: {
    access: ReviewerAccessRow;
    reviewer?: string | { id: string };
    appealId: string;
    outcome: string;
    decisionMessage?: string;
  },
) {
  const deciderId = input.reviewer ? actorIdOf(input.reviewer) : input.access.userId;
  if (input.outcome !== "uphold" && input.outcome !== "overturn") {
    throw new ReviewError(422, "validation_failed", "outcome must be uphold or overturn.", [
      { path: "outcome", issue: "outcome_invalid", message: "must be uphold|overturn" },
    ]);
  }
  const rows = await db.select().from(appeals).where(eq(appeals.id, input.appealId));
  const appeal = rows[0];
  if (!appeal) throw new ReviewError(404, "not_found", "Appeal not found.");
  if (appeal.status !== "open") {
    throw new ReviewError(409, "appeal_decided", "This appeal has already been decided.");
  }
  const strikeRows = await db.select().from(strikes).where(eq(strikes.id, appeal.strikeId));
  const strike = strikeRows[0];
  if (!strike) throw new ReviewError(404, "not_found", "Strike not found.");
  if (strike.issuedBy === deciderId) {
    throw new ReviewError(
      403,
      "separation_of_duties",
      "The reviewer who issued a strike cannot decide its appeal.",
    );
  }

  const decisionMessage = (input.decisionMessage ?? "").slice(0, 5000);
  const [updated] = await db
    .update(appeals)
    .set({
      status: "decided",
      outcome: input.outcome,
      decidedBy: deciderId,
      decisionMessage,
      decidedAt: new Date(),
    })
    .where(eq(appeals.id, appeal.id))
    .returning();
  if (!updated) throw new ReviewError(500, "server_error", "Could not decide the appeal.");
  await recordAudit(db, {
    actor: deciderId,
    action: "appeal.decided",
    target: "organization",
    inputSummary: { organizationId: appeal.organizationId, appealId: appeal.id, outcome: input.outcome },
    result: "ok",
  });
  return appealView(updated);
}

/* ------------------------------ publisher reads ------------------------------ */

async function findOrgAgentOr404(db: Db, orgId: string, slug: string) {
  const rows = await db
    .select({ agent: agents, publisher: publishers })
    .from(agents)
    .innerJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(and(eq(agents.slug, slug), eq(publishers.organizationId, orgId)));
  const row = rows[0];
  if (!row) throw new ReviewError(404, "not_found", "Agent not found.");
  return row.agent;
}

/**
 * Publisher view of review decisions for one agent: internal notes are
 * NEVER included here (reviewer-private), public messages and the
 * publisher<->reviewer thread are.
 */
export async function listDecisionsForAgent(
  db: Db,
  input: { orgId: string; actorId: string; slug: string },
) {
  await assertMember(db, input.orgId, input.actorId);
  const agent = await findOrgAgentOr404(db, input.orgId, input.slug);
  const versionRows = await db
    .select()
    .from(agentVersions)
    .where(eq(agentVersions.agentId, agent.id));
  const versionIds = versionRows.map((v) => v.id);
  if (versionIds.length === 0) return [];
  const versionById = new Map(versionRows.map((v) => [v.id, v]));
  const rows = await db
    .select()
    .from(reviewDecisions)
    .where(inArray(reviewDecisions.agentVersionId, versionIds))
    .orderBy(desc(reviewDecisions.createdAt), desc(reviewDecisions.id));
  const items = [];
  for (const d of rows) {
    const msgs = await db
      .select()
      .from(reviewMessages)
      .where(eq(reviewMessages.decisionId, d.id))
      .orderBy(asc(reviewMessages.createdAt), asc(reviewMessages.id));
    const v = versionById.get(d.agentVersionId);
    items.push({
      id: d.id,
      agentVersionId: d.agentVersionId,
      version: v?.version ?? null,
      decision: d.decision,
      publicMessage: d.publicMessage,
      requiresReapproval: d.requiresReapproval,
      createdAt: d.createdAt.toISOString(),
      messages: msgs.map((m) => ({
        id: m.id,
        authorKind: m.authorKind,
        authorId: m.authorId,
        body: m.body,
        createdAt: m.createdAt.toISOString(),
      })),
    });
  }
  return items;
}

function messageView(row: typeof reviewMessages.$inferSelect) {
  return {
    id: row.id,
    decisionId: row.decisionId,
    authorKind: row.authorKind,
    authorId: row.authorId,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function addReviewerMessage(
  db: Db,
  input: { reviewerId: string; decisionId: string; body: string },
) {
  const body = (input.body ?? "").trim().slice(0, 5000);
  if (!body) {
    throw new ReviewError(422, "validation_failed", "Message text is required.", [
      { path: "body", issue: "body_required", message: "body is required" },
    ]);
  }
  const rows = await db.select().from(reviewDecisions).where(eq(reviewDecisions.id, input.decisionId));
  if (!rows[0]) throw new ReviewError(404, "not_found", "Decision not found.");
  const [row] = await db
    .insert(reviewMessages)
    .values({ decisionId: input.decisionId, authorKind: "reviewer", authorId: input.reviewerId, body })
    .returning();
  if (!row) throw new ReviewError(500, "server_error", "Could not post the message.");
  await recordAudit(db, {
    actor: input.reviewerId,
    action: "review.message_reviewer",
    target: "review_decision",
    inputSummary: { decisionId: input.decisionId, messageId: row.id },
    result: "ok",
  });
  return messageView(row);
}

export async function addPublisherMessage(
  db: Db,
  input: { orgId: string; actorId: string; decisionId: string; body: string },
) {
  const member = await assertMember(db, input.orgId, input.actorId);
  assertWriteRole(member);
  const body = (input.body ?? "").trim().slice(0, 5000);
  if (!body) {
    throw new ReviewError(422, "validation_failed", "Message text is required.", [
      { path: "body", issue: "body_required", message: "body is required" },
    ]);
  }
  const ctxRows = await db
    .select({ decision: reviewDecisions, version: agentVersions, agent: agents, publisher: publishers })
    .from(reviewDecisions)
    .innerJoin(agentVersions, eq(reviewDecisions.agentVersionId, agentVersions.id))
    .innerJoin(agents, eq(agentVersions.agentId, agents.id))
    .leftJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(eq(reviewDecisions.id, input.decisionId));
  const ctx = ctxRows[0];
  if (!ctx || ctx.publisher?.organizationId !== input.orgId) {
    throw new ReviewError(404, "not_found", "Decision not found.");
  }
  const [row] = await db
    .insert(reviewMessages)
    .values({ decisionId: input.decisionId, authorKind: "publisher", authorId: input.actorId, body })
    .returning();
  if (!row) throw new ReviewError(500, "server_error", "Could not post the message.");
  await recordAudit(db, {
    actor: input.actorId,
    action: "review.message_publisher",
    target: "review_decision",
    inputSummary: { organizationId: input.orgId, decisionId: input.decisionId, messageId: row.id },
    result: "ok",
  });
  return messageView(row);
}

export async function listStrikesForOrg(
  db: Db,
  input: { orgId: string; actorId: string; slug?: string | null },
) {
  await assertMember(db, input.orgId, input.actorId);
  let agentId: string | undefined;
  if (input.slug) {
    agentId = (await findOrgAgentOr404(db, input.orgId, input.slug)).id;
  }
  const rows = await db
    .select()
    .from(strikes)
    .where(
      agentId
        ? and(eq(strikes.organizationId, input.orgId), eq(strikes.agentId, agentId))
        : eq(strikes.organizationId, input.orgId),
    )
    .orderBy(desc(strikes.createdAt), desc(strikes.id))
    .limit(100);
  return rows.map(strikeView);
}

export { decisionView };
export type { ReviewerAccessRow };
