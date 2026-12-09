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

export async function runEvalSuite(
  db: Db,
  input: { workspaceId: string; agentSlug: string; actor: string; suiteName?: string },
  provider: ModelProvider,
) {
  const detail = await getAgentDetail(db, input.agentSlug);
  if (!detail) return null;
  const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, input.agentSlug));
  const agent = agentRows[0];
  if (!agent) return null;

  const suiteName = input.suiteName ?? "core";
  let passed = 0;
  const detailRows: Array<{ task: string; status: string }> = [];
  for (const task of EVAL_TASKS) {
    const { run } = await createRun(db, {
      workspaceId: input.workspaceId,
      agentSlug: input.agentSlug,
      task,
      actor: input.actor,
    });
    const finished = await executeRun(db, run.id, provider, input.actor, { dryRun: true });
    if (finished.status === "completed") passed += 1;
    detailRows.push({ task, status: finished.status });
  }
  const scoreBp = Math.round((passed / EVAL_TASKS.length) * 10_000);
  const [row] = await db
    .insert(evalResults)
    .values({
      agentId: agent.id,
      version: detail.version,
      suiteName,
      score: scoreBp,
      sampleSize: EVAL_TASKS.length,
      detail: { tasks: detailRows, providerKind: provider.kind },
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
