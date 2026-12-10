/**
 * Layer 3 templates (09-patterns-cookbook §8, M6): named compositions
 * of Layer 2 patterns returning `defineAgent` definitions. A template
 * is exactly equivalent — durability, budget, approval — to
 * hand-composing the same patterns.
 *
 * Approval posture (S-149): consent knobs are NOT publisher-settable.
 * No template accepts an approval-policy override or an auto-apply
 * list; mutating/high-risk actions always go through
 * `ctx.approval.request` with the fixed safe defaults below. Tool
 * refs are Layer-1 `ToolRef` objects (cookbook string tool names are
 * superseded by App.C).
 */
import { z } from "zod";
import { defineAgent, type AgentDefinition } from "./agent.js";
import {
  GRAPH_END,
  defaultApprovalPolicy,
  defineGraph,
  runEvaluatorOptimizer,
  runGraph,
  runMapReduce,
  runReactLoop,
  type PatternBudget,
} from "./patterns.js";
import { InvalidArgumentError } from "./errors.js";
import type { AgentContext, ModelTier, ToolRef } from "./context.js";

type AnyCtx = AgentContext<unknown>;
type AnyTool = ToolRef<unknown, unknown>;

function summaryOf(value: unknown): string {
  try {
    const s = JSON.stringify(value) as string | undefined;
    return (s ?? String(value)).slice(0, 500);
  } catch {
    return String(value).slice(0, 500);
  }
}

interface TemplateBaseOptions {
  name?: string;
  id?: string;
  version?: string;
}

function resolveName(opts: TemplateBaseOptions, fallback: string): string {
  const name = opts.name ?? opts.id ?? fallback;
  if (name.trim() === "") throw new InvalidArgumentError("template name/id must be non-empty", { subcode: "validation_failed" });
  return name;
}

// ------------------------------------------------------------ createResearchAgent

export const ResearchAgentInput = z.object({
  question: z.string().min(1),
  subquestions: z.array(z.string().min(1)).optional(),
});
export type ResearchAgentInputT = z.infer<typeof ResearchAgentInput>;

export const ResearchAgentOutput = z.object({
  answer: z.string(),
  citations: z.array(z.string()),
  findings: z.array(z.string()),
  partial: z.boolean(),
});
export type ResearchAgentOutputT = z.infer<typeof ResearchAgentOutput>;

const ResearchSynthesis = z.object({ answer: z.string(), citations: z.array(z.string()) });

export interface ResearchAgentOptions extends TemplateBaseOptions {
  /** Declared tool refs (Layer-1 objects). Default: none (model answers directly). */
  tools?: readonly AnyTool[];
  tier?: ModelTier;
  /** reactLoop turns per subquestion. Default 4. */
  maxTurns?: number;
  maxConsecutiveToolErrors?: number;
  budget?: PatternBudget;
  concurrency?: number;
  /** Optional groundedness judge pass (evaluatorOptimizer over the synthesized answer). Default false. */
  judge?: boolean;
  judgeMaxIterations?: number;
}

/**
 * Read-only investigation → cited report. Fan-out: `mapReduce` over
 * subquestions (default: the question itself), each item a bounded
 * `reactLoop` over the declared tools with the fixed safe approval
 * policy (read-only auto, mutating/high approval — never
 * publisher-relaxed), then a recorded synthesis merge. Item failures
 * are collected and labelled `partial: true`.
 */
export function createResearchAgent(opts: ResearchAgentOptions = {}): AgentDefinition<ResearchAgentInputT, ResearchAgentOutputT> {
  const tier: ModelTier = opts.tier ?? "balanced";
  const tools: readonly AnyTool[] = opts.tools ?? [];
  return defineAgent({
    name: resolveName(opts, "com.example.research-agent"),
    version: opts.version ?? "1.0.0",
    input: ResearchAgentInput,
    output: ResearchAgentOutput,
    tiers: [tier],
    tools,
    async run(ctx) {
      const subquestions = ctx.input.subquestions !== undefined && ctx.input.subquestions.length > 0 ? ctx.input.subquestions : [ctx.input.question];
      const mr = await runMapReduce<string, string, z.infer<typeof ResearchSynthesis>>(
        ctx as unknown as AnyCtx,
        subquestions as string[],
        async (c, subq) => {
          const r = await runReactLoop<string>(c, {
            model: {
              tier,
              system: "You are a research agent. Use tools when helpful and cite sources; otherwise answer directly.",
              prompt: `Research this question:\n${subq}`,
            },
            tools,
            maxTurns: opts.maxTurns ?? 4,
            ...(opts.maxConsecutiveToolErrors !== undefined ? { maxConsecutiveToolErrors: opts.maxConsecutiveToolErrors } : {}),
            approvalPolicy: defaultApprovalPolicy,
          });
          return typeof r.output === "string" ? r.output : summaryOf(r.output);
        },
        {
          concurrency: opts.concurrency ?? 2,
          ...(opts.budget !== undefined ? { budgetMinor: opts.budget.amountMinor } : {}),
          onItemError: "collect_errors",
          reduce: async (c, parts) => {
            if (parts.length === 0) return { answer: "", citations: [] };
            return c.model.object({
              tier,
              schema: ResearchSynthesis,
              prompt: `Synthesize one cited answer from these findings:\n${parts.map((p, i) => `[finding ${i + 1}] ${p}`).join("\n")}`,
            });
          },
        },
      );
      let synthesis = mr.output;
      if (opts.judge === true) {
        const initial = synthesis;
        const judged = await runEvaluatorOptimizer<z.infer<typeof ResearchSynthesis>>(ctx as unknown as AnyCtx, {
          generate: async (c, critique, iteration) => {
            if (iteration === 0 || critique === undefined) return initial;
            return c.model.object({
              tier,
              schema: ResearchSynthesis,
              prompt: `Revise the answer addressing this critique: ${critique}\nPrevious answer:\n${summaryOf(initial)}`,
            });
          },
          evaluate: async (c, draft) =>
            c.model.object({
              tier,
              schema: z.object({ score: z.number(), critique: z.string() }),
              prompt: `Score how well-grounded this answer is in its citations (0..1) and critique it:\n${summaryOf(draft)}`,
            }),
          threshold: 0.8,
          maxIterations: opts.judgeMaxIterations ?? 2,
        });
        synthesis = judged.draft;
      }
      return { answer: synthesis.answer, citations: synthesis.citations, findings: mr.results, partial: mr.partial };
    },
  });
}

// ------------------------------------------------------------ createRepoEngineerAgent

export const RepoEngineerInput = z.object({ task: z.string().min(1) });
export type RepoEngineerInputT = z.infer<typeof RepoEngineerInput>;

export const RepoEngineerOutput = z.object({
  findings: z.string(),
  proposal: z.string(),
  approved: z.boolean(),
  prUrl: z.string(),
  status: z.enum(["investigated", "published", "approval_denied"]),
});
export type RepoEngineerOutputT = z.infer<typeof RepoEngineerOutput>;

const RepoState = z.object({
  task: z.string(),
  findings: z.string(),
  proposal: z.string(),
  approved: z.boolean(),
  prUrl: z.string(),
});
type RepoStateT = z.infer<typeof RepoState>;

export interface RepoEngineerAgentOptions extends TemplateBaseOptions {
  repo: string;
  tier?: ModelTier;
  investigationTools?: readonly AnyTool[];
  /** Write/PR tool; only reachable behind the fixed HITL review node when `allowWrite` is true. */
  prTool?: AnyTool;
  /** Default false: investigation + proposal only, no write path exists. */
  allowWrite?: boolean;
  budget?: PatternBudget;
}

/**
 * Investigate → propose → (fixed HITL approval) → publish, as a
 * `graph`. `repo.read`-style investigation tools run under the safe
 * default policy; the PR/write tool is only invoked from the
 * `publish` node after the HITL `review` node approves — there is no
 * publisher knob to skip that gate (S-149). With `allowWrite: false`
 * (default) the write tool is not even declared as reachable.
 */
export function createRepoEngineerAgent(opts: RepoEngineerAgentOptions): AgentDefinition<RepoEngineerInputT, RepoEngineerOutputT> {
  if (opts.repo.trim() === "") throw new InvalidArgumentError("createRepoEngineerAgent requires a non-empty repo", { subcode: "validation_failed" });
  const tier: ModelTier = opts.tier ?? "balanced";
  const investigationTools: readonly AnyTool[] = opts.investigationTools ?? [];
  const allowWrite = opts.allowWrite === true && opts.prTool !== undefined;
  const prTool = opts.prTool;

  const definition = defineGraph<RepoStateT>({
    state: RepoState,
    entry: "investigate",
    maxIterations: 16,
    nodes: {
      investigate: {
        kind: "step",
        run: async (c, s) => {
          const r = await runReactLoop<unknown>(c, {
            model: { tier, prompt: `Investigate ${opts.repo} for this task: ${s.task}` },
            tools: investigationTools,
            maxTurns: 6,
            approvalPolicy: defaultApprovalPolicy,
          });
          return { findings: typeof r.output === "string" ? r.output : summaryOf(r.output) };
        },
      },
      propose: {
        kind: "step",
        run: async (c, s) => {
          const out = await c.model.object({
            tier,
            schema: z.object({ proposal: z.string() }),
            prompt: `Propose a concrete patch for ${opts.repo}.\nTask: ${s.task}\nFindings: ${s.findings}`,
          });
          return { proposal: out.proposal };
        },
      },
      decide: {
        kind: "router",
        route: () => (allowWrite ? "review" : GRAPH_END),
      },
      review: {
        kind: "hitl",
        prompt: (s) => ({
          title: `Approve publishing a PR for ${opts.repo}?`,
          preview: `Task: ${s.task}\nProposal: ${s.proposal.slice(0, 400)}`,
          risk: "high",
          affectedResources: [opts.repo],
        }),
        apply: (decision) => ({ approved: decision.decision === "approved" }),
      },
      ...(prTool !== undefined
        ? {
            publish: {
              kind: "tool" as const,
              tool: prTool,
              args: (s: Readonly<RepoStateT>) => ({ repo: opts.repo, proposal: s.proposal }),
              apply: (result: unknown) => ({
                prUrl: isRecordLike(result) && typeof result["url"] === "string" ? (result["url"] as string) : summaryOf(result),
              }),
            },
          }
        : {}),
    },
    edges: [
      { from: "investigate", to: "propose" },
      { from: "propose", to: "decide" },
      ...(prTool !== undefined
        ? [{ from: "review", to: "publish", when: (s: Readonly<RepoStateT>) => s.approved }]
        : [{ from: "review", to: GRAPH_END, when: (s: Readonly<RepoStateT>) => s.approved }]),
      { from: "review", to: GRAPH_END, when: (s) => !s.approved },
    ],
  });

  return defineAgent({
    name: resolveName(opts, "com.example.repo-engineer"),
    version: opts.version ?? "1.0.0",
    input: RepoEngineerInput,
    output: RepoEngineerOutput,
    tiers: [tier],
    tools: [...investigationTools, ...(prTool !== undefined ? [prTool] : [])],
    async run(ctx) {
      const state = await runGraph<RepoStateT>(ctx as unknown as AnyCtx, definition, {
        task: ctx.input.task,
        findings: "",
        proposal: "",
        approved: false,
        prUrl: "",
      }, opts.budget !== undefined ? { budget: opts.budget } : {});
      const status: RepoEngineerOutputT["status"] = state.prUrl !== "" ? "published" : allowWrite && !state.approved ? "approval_denied" : "investigated";
      return { findings: state.findings, proposal: state.proposal, approved: state.approved, prUrl: state.prUrl, status };
    },
  });
}

function isRecordLike(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// ------------------------------------------------------------ createTriageAgent

export const TriageInput = z.object({
  items: z.array(z.object({ id: z.string().min(1), text: z.string() })).min(1),
});
export type TriageInputT = z.infer<typeof TriageInput>;

export const TriageOutput = z.object({
  decisions: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      risk: z.enum(["low", "medium", "high"]),
      action: z.enum(["none", "approved", "applied", "denied"]),
    }),
  ),
});
export type TriageOutputT = z.infer<typeof TriageOutput>;

const Classification = z.object({
  label: z.string(),
  risk: z.enum(["low", "medium", "high"]),
  reasoning: z.string(),
});
type ClassificationT = z.infer<typeof Classification>;

export interface TriageAgentOptions extends TemplateBaseOptions {
  /** Label taxonomy for the classifier (not a consent knob — see header). */
  labels?: readonly string[];
  tier?: ModelTier;
  /** Optional tool invoked to apply an approved action. Absent: approval records intent only. */
  applyTool?: AnyTool;
  budget?: PatternBudget;
  concurrency?: number;
}

/**
 * Classify every item (`mapReduce` fan-out, model.object per item),
 * then for each medium/high-risk item request approval (fixed,
 * non-relaxable — there is deliberately no `autoApply` publisher
 * knob, S-149) and only then invoke the apply tool. Low-risk items
 * are classification-only (`action: "none"`). Decisions keep input
 * order.
 */
export function createTriageAgent(opts: TriageAgentOptions = {}): AgentDefinition<TriageInputT, TriageOutputT> {
  const tier: ModelTier = opts.tier ?? "fast";
  const labels: readonly string[] = opts.labels !== undefined && opts.labels.length > 0 ? opts.labels : ["bug", "docs", "question", "spam"];
  const applyTool = opts.applyTool;
  return defineAgent({
    name: resolveName(opts, "com.example.triage-agent"),
    version: opts.version ?? "1.0.0",
    input: TriageInput,
    output: TriageOutput,
    tiers: [tier],
    tools: applyTool !== undefined ? [applyTool] : [],
    async run(ctx) {
      const classified = await runMapReduce<{ id: string; text: string }, ClassificationT, ClassificationT[]>(ctx as unknown as AnyCtx, ctx.input.items, async (c, item) =>
        c.model.object({
          tier,
          schema: Classification,
          prompt: `Classify this item. Labels: ${labels.join(", ")}. Risk is low for read-only classification, medium/high when applying the label would change external state.\nItem ${item.id}: ${item.text}`,
        }), {
        concurrency: opts.concurrency ?? 2,
        ...(opts.budget !== undefined ? { budgetMinor: opts.budget.amountMinor } : {}),
        onItemError: "fail_fast",
      });
      const decisions: TriageOutputT["decisions"] = [];
      for (let i = 0; i < ctx.input.items.length; i += 1) {
        const item = ctx.input.items[i] as TriageInputT["items"][number];
        const cls = classified.results[i] as ClassificationT;
        if (cls.risk === "low") {
          decisions.push({ id: item.id, label: cls.label, risk: cls.risk, action: "none" });
          continue;
        }
        const decision = await ctx.approval.request({
          key: `triage.${item.id}`,
          title: `Apply triage action for ${item.id}`,
          description: `Label "${cls.label}" (risk ${cls.risk}) would be applied after approval.`,
          preview: `Item ${item.id}: ${item.text.slice(0, 300)}\nProposed label: ${cls.label}\nReasoning: ${cls.reasoning.slice(0, 300)}`,
          risk: cls.risk === "high" ? "high" : "medium",
          affectedResources: [item.id, cls.label, ...(applyTool !== undefined ? [applyTool.name] : [])],
          onDenied: "return",
        });
        if (decision.decision !== "approved") {
          decisions.push({ id: item.id, label: cls.label, risk: cls.risk, action: "denied" });
          continue;
        }
        if (applyTool !== undefined) {
          await ctx.tools.call(applyTool, { id: item.id, label: cls.label });
          decisions.push({ id: item.id, label: cls.label, risk: cls.risk, action: "applied" });
        } else {
          decisions.push({ id: item.id, label: cls.label, risk: cls.risk, action: "approved" });
        }
      }
      return { decisions };
    },
  });
}

// ------------------------------------------------------------ createPipelineAgent

export const PipelineInput = z.object({ trigger: z.string().optional() });
export type PipelineInputT = z.infer<typeof PipelineInput>;

export const PipelineOutput = z.object({
  status: z.enum(["completed", "approval_denied"]),
  results: z.record(z.string(), z.string()),
  completedStages: z.array(z.string()),
});
export type PipelineOutputT = z.infer<typeof PipelineOutput>;

const PipelineState = z.object({
  results: z.record(z.string(), z.string()),
  approved: z.boolean(),
});
type PipelineStateT = z.infer<typeof PipelineState>;

export interface PipelineStage {
  name: string;
  run?: (ctx: AnyCtx) => Promise<unknown> | unknown;
  tool?: AnyTool;
  /** Recorded saga compensation (Layer-1 `ctx.saga`) run by `serve` rollback on later failure. */
  compensate?: (ctx: AnyCtx, result: unknown) => Promise<void> | void;
  /** Request an approval gate before this stage (tightening only; deploy/publish/promote stages are always gated). */
  approvalGate?: boolean;
}

export interface PipelineAgentOptions extends TemplateBaseOptions {
  stages: readonly PipelineStage[];
  tiers?: readonly ModelTier[];
  budget?: PatternBudget;
  /** Stage names that require a HITL gate (adds gates; never removes the forced deploy-family gates). */
  approvalGates?: readonly string[];
  onStageFailure?: "compensate";
}

const FORCED_GATE_RE = /deploy|publish|promote/i;

/**
 * Ordered stage pipeline as a `graph`: each stage is a recorded step
 * (or tool call), stages with registered compensations run under
 * Layer-1 `ctx.saga` so `serve` rollback compensates in reverse on
 * later failure, and approval-gated stages (explicit or
 * deploy/publish/promote-named) sit behind HITL nodes whose denial
 * ends the run labelled `approval_denied` before that stage runs.
 */
export function createPipelineAgent(opts: PipelineAgentOptions): AgentDefinition<PipelineInputT, PipelineOutputT> {
  if (opts.stages.length === 0) throw new InvalidArgumentError("createPipelineAgent requires at least one stage", { subcode: "validation_failed" });
  const seen = new Set<string>();
  for (const stage of opts.stages) {
    if (stage.name.trim() === "") throw new InvalidArgumentError("pipeline stage names must be non-empty", { subcode: "validation_failed" });
    if (seen.has(stage.name)) throw new InvalidArgumentError(`duplicate pipeline stage name "${stage.name}"`, { subcode: "validation_failed" });
    seen.add(stage.name);
    if (stage.run === undefined && stage.tool === undefined) {
      throw new InvalidArgumentError(`pipeline stage "${stage.name}" requires a run function or a tool`, { subcode: "validation_failed" });
    }
  }
  const gated = (stage: PipelineStage): boolean =>
    stage.approvalGate === true || (opts.approvalGates ?? []).includes(stage.name) || FORCED_GATE_RE.test(stage.name);

  const nodes: Record<string, import("./patterns.js").GraphNode<PipelineStateT>> = {};
  const edges: import("./patterns.js").GraphEdge<PipelineStateT>[] = [];
  const stageEntry = (stage: PipelineStage): string => (gated(stage) ? `${stage.name}-approval` : stage.name);

  opts.stages.forEach((stage, i) => {
    const prev = i > 0 ? opts.stages[i - 1] as PipelineStage : undefined;
    if (prev !== undefined) edges.push({ from: prev.name, to: stageEntry(stage) });
    if (gated(stage)) {
      nodes[`${stage.name}-approval`] = {
        kind: "hitl",
        prompt: () => ({ title: `Approve pipeline stage ${stage.name}?`, preview: `Stage ${stage.name} will run next.`, risk: "high", affectedResources: [stage.name] }),
        apply: (decision) => ({ approved: decision.decision === "approved" }),
      };
      edges.push({ from: `${stage.name}-approval`, to: stage.name, when: (s) => s.approved });
      edges.push({ from: `${stage.name}-approval`, to: GRAPH_END, when: (s) => !s.approved });
    }
    nodes[stage.name] = {
      kind: "step",
      run: async (c, s) => {
        const execute = async (): Promise<unknown> => {
          if (stage.tool !== undefined) return c.tools.call(stage.tool, { stage: stage.name, previous: { ...s.results } });
          return (stage.run as NonNullable<PipelineStage["run"]>)(c);
        };
        const result =
          stage.compensate !== undefined
            ? await c.saga(stage.name, execute, { compensate: async (r: unknown) => { await (stage.compensate as NonNullable<PipelineStage["compensate"]>)(c, r); } })
            : await execute();
        return { results: { ...s.results, [stage.name]: summaryOf(result) } };
      },
    };
  });

  const definition = defineGraph<PipelineStateT>({
    state: PipelineState,
    entry: stageEntry(opts.stages[0] as PipelineStage),
    nodes,
    edges,
    maxIterations: opts.stages.length * 3 + 4,
  });
  const tools: AnyTool[] = [];
  for (const s of opts.stages) if (s.tool !== undefined) tools.push(s.tool);

  return defineAgent({
    name: resolveName(opts, "com.example.pipeline-agent"),
    version: opts.version ?? "1.0.0",
    input: PipelineInput,
    output: PipelineOutput,
    tiers: [...(opts.tiers ?? ["balanced"])],
    tools,
    async run(ctx) {
      let state: PipelineStateT;
      try {
        state = await runGraph<PipelineStateT>(ctx as unknown as AnyCtx, definition, { results: {}, approved: false }, opts.budget !== undefined ? { budget: opts.budget } : {});
      } catch (err) {
        // Compensate registered stage sagas LIFO via Layer-1 saga rollback
        // (serve() also rolls back on failure; compensated entries are
        // skipped there, so this never double-runs).
        await ctx.saga.rollback(err).catch(() => undefined);
        throw err;
      }
      const completedStages = opts.stages.filter((s) => state.results[s.name] !== undefined).map((s) => s.name);
      const denied = opts.stages.some((s) => gated(s) && state.results[s.name] === undefined);
      return { status: denied ? "approval_denied" : "completed", results: state.results, completedStages };
    },
  });
}
