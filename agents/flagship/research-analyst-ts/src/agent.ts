/**
 * Flagship: Deep Research Analyst (TypeScript, SDK M8 local scope).
 *
 * Composition (cookbook patterns on Layer-1 public APIs only):
 * - `runMapReduce` fan-out over research subquestions (budget escrow
 *   split per branch via Layer-1 `ctx.parallel` budget);
 * - per-item `runReactLoop` over declared ToolRefs (`web.search`,
 *   `web.fetch`) with the fixed safe approval policy (read-only auto —
 *   publisher code cannot relax it, S-149) and a compaction hook that
 *   truncates older turns before context pressure grows;
 * - synthesis via `ctx.model.object` restricted to citation labels the
 *   agent itself recorded per tool call; each emitted citation is
 *   bound back to the recorded step path of the item step that ran the
 *   tool call, so a citation can never point at an unexecuted source;
 * - report persisted as a JSON artifact and citations rendered with
 *   `ctx.ui.citationList`.
 *
 * Honest scope: built + tested locally against fake transports only.
 * NOT published to the storefront (Portal D2/D3 are not built yet) —
 * see README.md in this directory.
 */
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  defineAgent,
  defineToolRef,
  defaultApprovalPolicy,
  runMapReduce,
  runReactLoop,
  serve,
  stdioTransport,
  type ModelMessageLike,
} from "@agentstore/agent";

/** Parent budget cap in integer minor units (USD cents at the ledger). */
export const RESEARCH_BUDGET_MINOR = 600;
export const RESEARCH_BUDGET_CURRENCY = "USD";

export const WebSearchTool = defineToolRef({
  name: "web.search",
  idempotency: "idempotent",
  input: z.object({ q: z.string() }),
  output: z.object({ hits: z.array(z.string()) }),
});

export const WebFetchTool = defineToolRef({
  name: "web.fetch",
  idempotency: "idempotent",
  input: z.object({ url: z.string() }),
  output: z.object({ text: z.string() }),
});

export const ResearchInput = z.object({
  question: z.string().min(1),
  subquestions: z.array(z.string().min(1)).optional(),
});
export type ResearchInputT = z.infer<typeof ResearchInput>;

export const BoundCitation = z.object({ label: z.string(), stepPath: z.string() });
export type BoundCitationT = z.infer<typeof BoundCitation>;

export const ResearchOutput = z.object({
  answer: z.string(),
  citations: z.array(BoundCitation),
  findings: z.array(z.string()),
  partial: z.boolean(),
  reportArtifactId: z.string(),
});
export type ResearchOutputT = z.infer<typeof ResearchOutput>;

const Synthesis = z.object({ answer: z.string(), citationLabels: z.array(z.string()) });
type SynthesisT = z.infer<typeof Synthesis>;

interface BoundFinding {
  stepPath: string;
  text: string;
  citations: BoundCitationT[];
}

/**
 * Compaction hook for `runReactLoop`: keep a system marker plus the two
 * newest messages. Pure truncation over the recorded message window —
 * deliberately no model call, so compaction itself cannot spend budget
 * or invent content (cookbook §3.5 keeps the compacted window a
 * recorded step result either way; the loop records it).
 */
export function compactResearchMessages(messages: readonly ModelMessageLike[]): ModelMessageLike[] {
  const marker: ModelMessageLike = { role: "system", content: "[earlier research turns compacted]" };
  return [marker, ...messages.slice(-2)];
}

export const researchAnalyst = defineAgent<ResearchInputT, ResearchOutputT>({
  name: "com.example.flagship-research-analyst",
  version: "1.0.0",
  input: ResearchInput,
  output: ResearchOutput,
  tiers: ["balanced"],
  tools: [WebSearchTool, WebFetchTool],
  async run(ctx) {
    const subquestions =
      ctx.input.subquestions !== undefined && ctx.input.subquestions.length > 0
        ? ctx.input.subquestions
        : [ctx.input.question];

    const mr = await runMapReduce<string, BoundFinding, SynthesisT>(ctx, subquestions, async (c, subq, index) => {
      // The whole per-item investigation is one recorded step; its step
      // path is the provenance anchor every citation from this item
      // binds to (tool calls inside replay under this step path).
      return c.step(`research.item.${index}`, async (stepCtx) => {
        const r = await runReactLoop<string>(c, {
          model: {
            tier: "balanced",
            system: "You are a research agent. Use tools when helpful and stop once you can answer.",
            prompt: `Research this subquestion:\n${subq}`,
          },
          tools: [WebSearchTool, WebFetchTool],
          maxTurns: 4,
          compactEveryTurns: 2,
          compactThresholdMessages: 6,
          compact: async (_cc, msgs) => compactResearchMessages(msgs),
          approvalPolicy: defaultApprovalPolicy,
        });
        const citations: BoundCitationT[] = r.calls
          .filter((call) => call.ok)
          .map((call) => ({ label: `${call.tool}:${JSON.stringify(call.args)}`, stepPath: stepCtx.stepPath }));
        return {
          stepPath: stepCtx.stepPath,
          text: typeof r.output === "string" ? r.output : JSON.stringify(r.output),
          citations,
        };
      });
    }, {
      concurrency: 2,
      budgetMinor: RESEARCH_BUDGET_MINOR,
      onItemError: "collect_errors",
      reduce: async (c, parts) => {
        if (parts.length === 0) return { answer: "No findings could be gathered.", citationLabels: [] };
        const available = parts.flatMap((p) => p.citations.map((x) => x.label));
        return c.model.object({
          tier: "balanced",
          schema: Synthesis,
          prompt: [
            "Synthesize one cited answer from these findings. Use only these exact citation labels:",
            ...available,
            "Findings:",
            ...parts.map((p, i) => `[finding ${i + 1}] ${p.text}`),
          ].join("\n"),
        });
      },
    });

    // Bind synthesis-chosen labels back to recorded step paths. A label
    // the model invents (not produced by an executed tool call) is
    // dropped, never emitted as a citation.
    const byLabel = new Map<string, BoundCitationT>();
    for (const part of mr.results) for (const cit of part.citations) byLabel.set(cit.label, cit);
    const citations: BoundCitationT[] = [];
    for (const label of mr.output.citationLabels) {
      const bound = byLabel.get(label);
      if (bound !== undefined && !citations.includes(bound)) citations.push(bound);
    }

    if (citations.length > 0) {
      await ctx.ui.render(ctx.ui.citationList(citations.map((x) => ({ label: x.label, stepPath: x.stepPath }))));
    }

    const report = {
      question: ctx.input.question,
      answer: mr.output.answer,
      citations,
      findings: mr.results.map((p) => p.text),
      partial: mr.partial,
      failedIndices: mr.failedIndices,
    };
    const ref = await ctx.artifacts.put(JSON.stringify(report, null, 2), {
      contentType: "application/json",
      filename: "research-report.json",
    });

    return {
      answer: mr.output.answer,
      citations,
      findings: report.findings,
      partial: mr.partial,
      reportArtifactId: ref.$artifact,
    };
  },
});

export async function main(): Promise<void> {
  await serve(researchAnalyst, stdioTransport(), { capabilities: ["durable_replay", "ui"] });
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  await main();
}
