import { and, desc, eq, sql } from "drizzle-orm";
import { index, integer, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import type { Db } from "../db/client.js";
import {
  agentVersions,
  agents,
  evalResults,
  installations,
  organizations,
  publishers,
  runs,
} from "../db/schema.js";
import { ListingError, assertMember } from "../catalog/devListings.js";

/**
 * Analytics rollups (D10, migration 0025 — defined LOCALLY here, not in
 * db/schema.ts, so this workstream never collides with parallel schema
 * edits; the coordinator folds this table into schema.ts later).
 *
 * Metrics (DB name → published camelCase → value semantics):
 * - runs_total        → runsTotal        → raw count of runs in window
 * - runs_completed    → runsCompleted    → raw count (status=completed)
 * - runs_failed       → runsFailed       → raw count (status=failed)
 * - success_rate      → successRate      → basis points (0..10000):
 *   completed/(completed+failed)*10000, sampleSize = completed+failed
 * - cost_minor_total  → costMinorTotal   → raw sum of runs.cost_minor
 * - installations     → installations    → raw count created in window
 * - eval_score        → evalScore        → basis points: mean of the
 *   latest-per-suite eval_results score (bp) for the published
 *   version; sampleSize = sum of those rows' sample sizes (0 if none)
 * `value_bp` stores bp for the two rate/score metrics and the raw
 * integer for the four count/cost metrics — documented per metric
 * here and in migration 0025.
 *
 * Suppression (k≥10): if the distinct-workspace count over runs in
 * the window is < 10, published metric values are null (never 0)
 * with reason "Too few workspaces to show". Raw values are still
 * persisted in the rollup table (internal materialization); the
 * published payload never exposes the distinct-workspace count.
 * Sample sizes stay published (same as /v1/agents/:slug/stats).
 *
 * Runs carry the agent slug in runs.input.agentSlug (jsonb) — the
 * same join computeRunStats (evals/service.ts) uses. Eval rows are
 * the latest per suite for the published version (not window-bound:
 * a score is a point-in-time property of a version, like
 * latestEvalResults).
 */

export const agentMetricRollups = pgTable(
  "agent_metric_rollups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "restrict",
    }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    agentSlug: text("agent_slug").notNull(),
    version: text("version"),
    metric: text("metric").notNull(),
    valueBp: integer("value_bp").notNull(),
    sampleSize: integer("sample_size").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    windowEnd: timestamp("window_end", { withTimezone: true }).notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("agent_metric_rollups_agent_metric_window_unique").on(
      table.agentId,
      table.metric,
      table.windowEnd,
    ),
    index("agent_metric_rollups_organization_idx").on(table.organizationId),
    index("agent_metric_rollups_slug_window_idx").on(table.agentSlug, table.windowEnd),
  ],
);

export const METRICS = [
  "runs_total",
  "runs_completed",
  "runs_failed",
  "success_rate",
  "cost_minor_total",
  "installations",
  "eval_score",
] as const;
export type MetricName = (typeof METRICS)[number];

export type MetricKey =
  | "runsTotal"
  | "runsCompleted"
  | "runsFailed"
  | "successRate"
  | "costMinorTotal"
  | "installations"
  | "evalScore";

export const METRIC_KEY_BY_NAME: Record<MetricName, MetricKey> = {
  runs_total: "runsTotal",
  runs_completed: "runsCompleted",
  runs_failed: "runsFailed",
  success_rate: "successRate",
  cost_minor_total: "costMinorTotal",
  installations: "installations",
  eval_score: "evalScore",
};

export const SUPPRESSED_WORKSPACE_THRESHOLD = 10;
export const SUPPRESSION_REASON = "Too few workspaces to show";

export interface MetricValue {
  value: number | null;
  sampleSize: number;
}

export type AnalyticsMetrics = Record<MetricKey, MetricValue>;

export interface AgentAnalytics {
  agentSlug: string;
  window: { hours: number; computedAt: string };
  computedAt: string;
  metrics: AnalyticsMetrics;
  suppressed: boolean;
  suppressionReason: string | null;
  suppression: { suppressed: boolean; reason: string | null; threshold: number };
}

/* ------------------------- pure computation ------------------------- */

export interface RollupRunRow {
  workspaceId: string;
  status: string;
  costMinor: number;
  createdAt: Date | string;
  input?: unknown;
}

export interface RollupInstallationRow {
  createdAt: Date | string;
}

export interface RollupEvalRow {
  suiteName: string;
  score: number;
  sampleSize: number;
  version?: string | null;
  createdAt: Date | string;
}

export interface ComputeRollupsInput {
  agentSlug?: string;
  runs: readonly RollupRunRow[];
  installations: readonly RollupInstallationRow[];
  evalResults: readonly RollupEvalRow[];
  /** Published version string; eval rows for other versions are ignored. */
  publishedVersion?: string | null;
  windowStart: Date;
  windowEnd: Date;
}

export interface ComputedRollups {
  metrics: Record<MetricKey, { value: number; sampleSize: number }>;
  distinctWorkspaceCount: number;
  suppressed: boolean;
  suppressionReason: string | null;
}

function toTime(v: Date | string): number {
  return v instanceof Date ? v.getTime() : new Date(v).getTime();
}

function agentSlugOfRun(run: RollupRunRow): string | null {
  const input = (run.input ?? {}) as { agentSlug?: unknown };
  return typeof input.agentSlug === "string" ? input.agentSlug : null;
}

/**
 * Pure rollup math over already-fetched rows (unit-testable without a
 * DB). Runs are filtered by input.agentSlug (when agentSlug given)
 * and createdAt within [windowStart, windowEnd]; installations by
 * createdAt within the window; eval rows by publishedVersion (when
 * given) with latest-per-suite taken regardless of window age.
 */
export function computeRollupsFromRows(input: ComputeRollupsInput): ComputedRollups {
  const startMs = input.windowStart.getTime();
  const endMs = input.windowEnd.getTime();
  const inWindow = (v: Date | string) => {
    const t = toTime(v);
    return t >= startMs && t <= endMs;
  };

  const windowRuns = input.runs.filter((r) => {
    if (!inWindow(r.createdAt)) return false;
    if (input.agentSlug !== undefined && agentSlugOfRun(r) !== input.agentSlug) return false;
    return true;
  });
  const completed = windowRuns.filter((r) => r.status === "completed").length;
  const failed = windowRuns.filter((r) => r.status === "failed").length;
  const terminal = completed + failed;
  const costMinorTotal = windowRuns.reduce(
    (sum, r) => sum + (Number.isFinite(r.costMinor) ? Math.trunc(r.costMinor) : 0),
    0,
  );
  const distinctWorkspaceCount = new Set(windowRuns.map((r) => r.workspaceId)).size;

  const windowInstallations = input.installations.filter((i) => inWindow(i.createdAt));

  const evalCandidates = input.evalResults.filter(
    (e) => input.publishedVersion == null || e.version === input.publishedVersion,
  );
  const latestBySuite = new Map<string, RollupEvalRow>();
  for (const row of evalCandidates) {
    const prev = latestBySuite.get(row.suiteName);
    if (!prev || toTime(row.createdAt) > toTime(prev.createdAt)) {
      latestBySuite.set(row.suiteName, row);
    }
  }
  const latestEvals = [...latestBySuite.values()];
  const evalScoreBp = latestEvals.length
    ? Math.round(latestEvals.reduce((s, e) => s + e.score, 0) / latestEvals.length)
    : 0;
  const evalSampleSize = latestEvals.reduce((s, e) => s + e.sampleSize, 0);

  const suppressed = distinctWorkspaceCount < SUPPRESSED_WORKSPACE_THRESHOLD;
  return {
    metrics: {
      runsTotal: { value: windowRuns.length, sampleSize: windowRuns.length },
      runsCompleted: { value: completed, sampleSize: windowRuns.length },
      runsFailed: { value: failed, sampleSize: windowRuns.length },
      successRate: {
        value: terminal > 0 ? Math.round((completed / terminal) * 10_000) : 0,
        sampleSize: terminal,
      },
      costMinorTotal: { value: costMinorTotal, sampleSize: windowRuns.length },
      installations: {
        value: windowInstallations.length,
        sampleSize: windowInstallations.length,
      },
      evalScore: { value: evalScoreBp, sampleSize: evalSampleSize },
    },
    distinctWorkspaceCount,
    suppressed,
    suppressionReason: suppressed ? SUPPRESSION_REASON : null,
  };
}

/** Shape raw computed metrics into the published (suppression-applied) payload. */
export function toPublishedAnalytics(args: {
  agentSlug: string;
  windowHours: number;
  computedAt: Date;
  metrics: Record<MetricKey, { value: number; sampleSize: number }>;
  suppressed: boolean;
}): AgentAnalytics {
  const metrics = {} as AnalyticsMetrics;
  for (const key of Object.keys(args.metrics) as MetricKey[]) {
    const m = args.metrics[key];
    metrics[key] = args.suppressed
      ? { value: null, sampleSize: m.sampleSize }
      : { value: m.value, sampleSize: m.sampleSize };
  }
  const reason = args.suppressed ? SUPPRESSION_REASON : null;
  const computedAt = args.computedAt.toISOString();
  return {
    agentSlug: args.agentSlug,
    window: { hours: args.windowHours, computedAt },
    computedAt,
    metrics,
    suppressed: args.suppressed,
    suppressionReason: reason,
    suppression: { suppressed: args.suppressed, reason, threshold: SUPPRESSED_WORKSPACE_THRESHOLD },
  };
}

/**
 * Metric-equality helper (D10 exit gate: portal == export): deep-equal
 * comparison over the published fields only (agentSlug, suppressed
 * flags/reason, and every metric's value+sampleSize). Freshness
 * timestamps (window.computedAt / computedAt) are deliberately
 * excluded — recompute-on-read legitimately advances them between
 * calls. Throws on mismatch; returns true when equal.
 */
export function assertMetricEquality(
  a: AgentAnalytics | Record<string, unknown>,
  b: AgentAnalytics | Record<string, unknown>,
): true {
  const norm = (x: AgentAnalytics | Record<string, unknown>) => {
    const payload = x as AgentAnalytics;
    const metrics = payload.metrics ?? {};
    const keys = Object.keys(metrics).sort();
    const normMetrics: Record<string, unknown> = {};
    for (const k of keys) {
      const m = (metrics as Record<string, { value?: unknown; sampleSize?: unknown }>)[k] ?? {};
      normMetrics[k] = { value: m.value ?? null, sampleSize: m.sampleSize ?? 0 };
    }
    return {
      agentSlug: payload.agentSlug ?? null,
      suppressed: payload.suppressed ?? payload.suppression?.suppressed ?? null,
      suppressionReason:
        payload.suppressionReason ?? payload.suppression?.reason ?? null,
      metrics: normMetrics,
    };
  };
  const na = norm(a);
  const nb = norm(b);
  if (JSON.stringify(na) !== JSON.stringify(nb)) {
    throw new Error(
      `Metric equality failed: ${JSON.stringify(na)} !== ${JSON.stringify(nb)}`,
    );
  }
  return true;
}

/* ------------------------------ DB layer ------------------------------ */

export interface RollupAgentMetricsInput {
  agentSlug: string;
  windowHours?: number;
  now?: Date;
  /** When set, the agent must belong to this org (404 otherwise, checked before any write). */
  organizationId?: string;
}

export interface RollupResult {
  agentId: string;
  agentSlug: string;
  organizationId: string | null;
  publishedVersion: string | null;
  windowStart: Date;
  windowEnd: Date;
  computedAt: Date;
  windowHours: number;
  distinctWorkspaceCount: number;
  suppressed: boolean;
  suppressionReason: string | null;
  /** Raw (un-suppressed) computed values, as persisted. */
  metrics: Record<MetricKey, { value: number; sampleSize: number }>;
}

interface ResolvedAgent {
  agent: typeof agents.$inferSelect;
  organizationId: string | null;
  publishedVersion: string | null;
}

async function resolveAgent(db: Db, slug: string): Promise<ResolvedAgent> {
  const rows = await db.select().from(agents).where(eq(agents.slug, slug));
  const agent = rows[0];
  if (!agent) throw new ListingError(404, "not_found", "Agent not found.");
  let organizationId: string | null = null;
  if (agent.publisherId) {
    const pubRows = await db
      .select()
      .from(publishers)
      .where(eq(publishers.id, agent.publisherId));
    organizationId = pubRows[0]?.organizationId ?? null;
  }
  const versionRows = await db
    .select({ version: agentVersions.version })
    .from(agentVersions)
    .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.state, "published")))
    .orderBy(desc(agentVersions.publishedAt), desc(agentVersions.updatedAt))
    .limit(1);
  return { agent, organizationId, publishedVersion: versionRows[0]?.version ?? null };
}

/** Member + agent-owned-by-org-publisher check; 404 cross-org (no leak). */
async function resolveOrgAgent(db: Db, orgId: string, actorId: string, slug: string): Promise<ResolvedAgent> {
  await assertMember(db, orgId, actorId);
  const resolved = await resolveAgent(db, slug);
  if (resolved.organizationId !== orgId) {
    throw new ListingError(404, "not_found", "Agent not found.");
  }
  return resolved;
}

/**
 * Compute the 24h (default) rollups for one agent from raw tables and
 * upsert one row per metric keyed by (agent_id, metric, window_end).
 * Returns the raw computed result including the internal distinct
 * workspace count (never published by getAgentAnalytics).
 */
export async function rollupAgentMetrics(
  db: Db,
  input: RollupAgentMetricsInput,
): Promise<RollupResult> {
  const windowHours = input.windowHours ?? 24;
  const windowEnd = input.now ?? new Date();
  const windowStart = new Date(windowEnd.getTime() - windowHours * 3_600_000);

  const { agent, organizationId, publishedVersion } = await resolveAgent(db, input.agentSlug);
  if (input.organizationId !== undefined && organizationId !== input.organizationId) {
    throw new ListingError(404, "not_found", "Agent not found.");
  }

  const allRuns = await db
    .select({
      workspaceId: runs.workspaceId,
      status: runs.status,
      costMinor: runs.costMinor,
      createdAt: runs.createdAt,
      input: runs.input,
    })
    .from(runs);
  const installRows = await db
    .select({ createdAt: installations.createdAt })
    .from(installations)
    .where(eq(installations.agentId, agent.id));
  const evalRows = await db
    .select({
      suiteName: evalResults.suiteName,
      score: evalResults.score,
      sampleSize: evalResults.sampleSize,
      version: evalResults.version,
      createdAt: evalResults.createdAt,
    })
    .from(evalResults)
    .where(eq(evalResults.agentId, agent.id));

  const computed = computeRollupsFromRows({
    agentSlug: input.agentSlug,
    runs: allRuns,
    installations: installRows,
    evalResults: evalRows,
    publishedVersion,
    windowStart,
    windowEnd,
  });

  const values = (Object.entries(METRIC_KEY_BY_NAME) as Array<[MetricName, MetricKey]>).map(
    ([metric, key]) => ({
      organizationId,
      agentId: agent.id,
      agentSlug: input.agentSlug,
      version: publishedVersion,
      metric,
      valueBp: computed.metrics[key].value,
      sampleSize: computed.metrics[key].sampleSize,
      windowStart,
      windowEnd,
      computedAt: windowEnd,
    }),
  );
  await db
    .insert(agentMetricRollups)
    .values(values)
    .onConflictDoUpdate({
      target: [agentMetricRollups.agentId, agentMetricRollups.metric, agentMetricRollups.windowEnd],
      set: {
        organizationId: sql`excluded.organization_id`,
        agentSlug: sql`excluded.agent_slug`,
        version: sql`excluded.version`,
        valueBp: sql`excluded.value_bp`,
        sampleSize: sql`excluded.sample_size`,
        windowStart: sql`excluded.window_start`,
        computedAt: sql`excluded.computed_at`,
      },
    });

  return {
    agentId: agent.id,
    agentSlug: input.agentSlug,
    organizationId,
    publishedVersion,
    windowStart,
    windowEnd,
    computedAt: windowEnd,
    windowHours,
    distinctWorkspaceCount: computed.distinctWorkspaceCount,
    suppressed: computed.suppressed,
    suppressionReason: computed.suppressionReason,
    metrics: computed.metrics,
  };
}

/**
 * Org-scoped analytics read: membership + publisher-org check (404
 * cross-org), recompute-on-read for a 24h window, then read the
 * persisted rollup rows back and shape the published payload.
 * Token scope `analytics:read` (D7/D1 token set, verifyToken seam in
 * orgs/tokens.ts) gates token callers at the route/service seam; this
 * function itself is session-member scoped — token enforcement is
 * not invented here.
 */
export async function getAgentAnalytics(
  db: Db,
  orgId: string,
  actorId: string,
  slug: string,
): Promise<AgentAnalytics> {
  const resolved = await resolveOrgAgent(db, orgId, actorId, slug);
  const rolled = await rollupAgentMetrics(db, { agentSlug: slug, windowHours: 24 });

  const rows = await db
    .select()
    .from(agentMetricRollups)
    .where(
      and(
        eq(agentMetricRollups.agentId, resolved.agent.id),
        eq(agentMetricRollups.windowEnd, rolled.windowEnd),
      ),
    );
  const metrics = { ...rolled.metrics } as Record<MetricKey, { value: number; sampleSize: number }>;
  let computedAt = rolled.computedAt;
  for (const row of rows) {
    const key = METRIC_KEY_BY_NAME[row.metric as MetricName];
    if (key) metrics[key] = { value: row.valueBp, sampleSize: row.sampleSize };
    if (row.computedAt > computedAt) computedAt = row.computedAt;
  }
  return toPublishedAnalytics({
    agentSlug: slug,
    windowHours: 24,
    computedAt,
    metrics,
    suppressed: rolled.suppressed,
  });
}

/** CSV encoding for one field (quotes when the value contains , " or newline). */
function csvField(v: string | number | null): string {
  if (v === null) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Export the same analytics payload as JSON (object) or CSV (string
 * with header metric,value,sample_size,computed_at; one row per
 * metric in canonical METRICS order, snake_case metric names,
 * suppressed values as empty fields).
 */
export async function exportAnalytics(
  db: Db,
  orgId: string,
  actorId: string,
  slug: string,
  format: "json" | "csv",
): Promise<AgentAnalytics | string> {
  const analytics = await getAgentAnalytics(db, orgId, actorId, slug);
  if (format === "json") return analytics;
  const lines = ["metric,value,sample_size,computed_at"];
  for (const metric of METRICS) {
    const key = METRIC_KEY_BY_NAME[metric];
    const m = analytics.metrics[key];
    lines.push(
      [csvField(metric), csvField(m.value), csvField(m.sampleSize), csvField(analytics.computedAt)].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}
