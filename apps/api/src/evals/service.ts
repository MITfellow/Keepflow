import { desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, evalResults, runs } from "../db/schema.js";
import { getAgentDetail } from "../catalog/service.js";
import { createRun, executeRun } from "../runtime/service.js";
import type { ModelProvider } from "../runtime/provider.js";

/**
 * Evals + trust (M10): reproducible suite runs stored with sample
 * sizes, run-derived success stats (server-side, with sample + date),
 * and a pure trust-score function.
 */

export interface RunStats {
  agentSlug: string;
  total: number;
  completed: number;
  failed: number;
  successRate: number | null;
  sampleSize: number;
  computedAt: string;
}

export async function computeRunStats(db: Db, agentSlug: string): Promise<RunStats> {
  const rows = await db.select().from(runs);
  const mine = rows.filter((r) => {
    // H-5: only production runs count toward trust stats (null = production).
    if (r.source != null && r.source !== "production") return false;
    const input = (r.input ?? {}) as { agentSlug?: string };
    return input.agentSlug === agentSlug;
  });
  const completed = mine.filter((r) => r.status === "completed").length;
  const failed = mine.filter((r) => r.status === "failed").length;
  const terminal = completed + failed;
  return {
    agentSlug,
    total: mine.length,
    completed,
    failed,
    successRate: terminal > 0 ? completed / terminal : null,
    sampleSize: terminal,
    computedAt: new Date().toISOString(),
  };
}

export interface TrustComponents {
  successRate: number | null;
  rating: number | null;
  ratingCount: number;
  evalScore: number | null;
  sampleSize: number;
}

export interface TrustScore {
  score: number | null;
  components: TrustComponents;
  computedAt: string;
  note: string;
}

/**
 * Pure trust score (0–100): 40% success rate, 30% rating, 20% best
 * eval score, 10% sample-size confidence (log-scaled to 200 samples).
 * Null ("Not enough runs yet") under 10 terminal samples.
 */
export function computeTrustScore(c: TrustComponents, now: Date = new Date()): TrustScore {
  if (c.sampleSize < 10 || c.successRate === null) {
    return {
      score: null,
      components: c,
      computedAt: now.toISOString(),
      note: "Not enough runs yet",
    };
  }
  const confidence = Math.min(1, Math.log10(c.sampleSize + 1) / Math.log10(201));
  const evalPart = c.evalScore ?? 0;
  const ratingPart = c.rating === null ? 0 : c.rating / 5;
  const score = Math.round(
    (0.4 * c.successRate + 0.3 * ratingPart + 0.2 * evalPart + 0.1 * confidence) * 100,
  );
  return {
    score: Math.max(0, Math.min(100, score)),
    components: c,
    computedAt: now.toISOString(),
    note: "Computed server-side from logged runs, ratings, and evals.",
  };
}

export async function trustForAgent(db: Db, agentSlug: string): Promise<TrustScore | null> {
  const detail = await getAgentDetail(db, agentSlug);
  if (!detail) return null;
  const stats = await computeRunStats(db, agentSlug);
  const evals = detail.evalSuites ?? [];
  const bestEval = evals.length ? Math.max(...evals.map((e) => e.score)) : null;
  return computeTrustScore({
    successRate: stats.successRate ?? detail.successRate,
    rating: detail.rating,
    ratingCount: detail.ratingCount,
    evalScore: bestEval,
    sampleSize: Math.max(stats.sampleSize, detail.successSample),
  });
}

const EVAL_TASKS = [
  "Summarize today's priorities in three bullets",
  "Draft a reply to an important message",
  "Plan tomorrow around fixed meetings",
  "Extract action items from a transcript",
  "Find duplicate subscriptions in a list",
];

export interface EvalCaseTask {
  task: string;
  expectContains?: string | null;
}

export interface RunEvalSuiteCoreInput {
  workspaceId: string;
  agentSlug: string;
  actor: string;
  tasks: Array<EvalCaseTask>;
  grader: string;
  provider: ModelProvider;
  suiteName: string;
  version?: string;
  /** Provenance threaded to createRun (H-5); defaults to production. */
  source?: string;
  organizationId?: string | null;
}

export interface RunEvalSuiteCoreResult {
  agentId: string;
  version: string;
  scoreBp: number;
  sampleSize: number;
  providerKind: string;
  cases: Array<{ task: string; status: string; passed: boolean }>;
}

/** Output text of a finished run (provider text, else stringified checkpoint). */
function runOutputText(finished: { output?: unknown; checkpoint?: unknown }): string {
  const output = (finished.output ?? {}) as { text?: unknown };
  if (typeof output.text === "string" && output.text.length > 0) return output.text;
  if (finished.checkpoint != null) return JSON.stringify(finished.checkpoint);
  return typeof output.text === "string" ? output.text : "";
}

/**
 * Generalized eval-suite core (D5): runs each task through the real
 * createRun/executeRun path against the published version (dry-run).
 * Pass criteria: grader "contains" → run completed AND (no
 * expectContains OR output includes it, case-insensitive); grader
 * "completes" → run completed. Returns null when the agent (or the
 * requested published version) does not exist. Does not write
 * eval_results — callers decide what to persist.
 */
export async function runEvalSuiteCore(
  db: Db,
  input: RunEvalSuiteCoreInput,
): Promise<RunEvalSuiteCoreResult | null> {
  const detail = await getAgentDetail(db, input.agentSlug, input.version);
  if (!detail) return null;
  const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, input.agentSlug));
  const agent = agentRows[0];
  if (!agent) return null;

  const cases: RunEvalSuiteCoreResult["cases"] = [];
  let passed = 0;
  for (const c of input.tasks) {
    const { run } = await createRun(db, {
      workspaceId: input.workspaceId,
      agentSlug: input.agentSlug,
      task: c.task,
      actor: input.actor,
      source: input.source ?? "production",
      organizationId: input.organizationId ?? null,
    });
    const finished = await executeRun(db, run.id, input.provider, input.actor, { dryRun: true });
    let ok = finished.status === "completed";
    if (ok && input.grader === "contains" && c.expectContains) {
      ok = runOutputText(finished).toLowerCase().includes(c.expectContains.toLowerCase());
    }
    if (ok) passed += 1;
    cases.push({ task: c.task, status: finished.status, passed: ok });
  }
  const sampleSize = input.tasks.length;
  return {
    agentId: agent.id,
    version: detail.version,
    scoreBp: sampleSize > 0 ? Math.round((passed / sampleSize) * 10_000) : 0,
    sampleSize,
    providerKind: input.provider.kind,
    cases,
  };
}

export async function runEvalSuite(
  db: Db,
  input: { workspaceId: string; agentSlug: string; actor: string; suiteName?: string },
  provider: ModelProvider,
) {
  const suiteName = input.suiteName ?? "core";
  const core = await runEvalSuiteCore(db, {
    workspaceId: input.workspaceId,
    agentSlug: input.agentSlug,
    actor: input.actor,
    tasks: EVAL_TASKS.map((task) => ({ task })),
    grader: "completes",
    provider,
    suiteName,
  });
  if (!core) return null;
  const [row] = await db
    .insert(evalResults)
    .values({
      agentId: core.agentId,
      version: core.version,
      suiteName,
      score: core.scoreBp,
      sampleSize: core.sampleSize,
      detail: {
        tasks: core.cases.map((c) => ({ task: c.task, status: c.status })),
        providerKind: provider.kind,
      },
    })
    .returning();
  return row ?? null;
}

export async function latestEvalResults(db: Db, agentSlug: string) {
  const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, agentSlug));
  const agent = agentRows[0];
  if (!agent) return [];
  const rows = await db
    .select()
    .from(evalResults)
    .where(eq(evalResults.agentId, agent.id))
    .orderBy(desc(evalResults.createdAt));
  const bySuite = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    if (!bySuite.has(r.suiteName)) bySuite.set(r.suiteName, r);
  }
  return [...bySuite.values()].map((r) => ({
    name: r.suiteName,
    version: r.version,
    score: r.score / 10_000,
    sampleSize: r.sampleSize,
    date: r.createdAt.toISOString(),
  }));
}

export async function relatedAgents(db: Db, agentSlug: string) {
  const detail = await getAgentDetail(db, agentSlug);
  if (!detail) return null;
  const { listCatalog } = await import("../catalog/service.js");
  const category = detail.categories[0];
  const page = await listCatalog(db, {
    category,
    sort: "rating",
    limit: 50,
  });
  return page.items.filter((a) => a.slug !== agentSlug).slice(0, 10);
}
