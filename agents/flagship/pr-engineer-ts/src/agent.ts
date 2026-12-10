/**
 * Flagship: PR-to-Production engineer (TypeScript, SDK M8 local scope).
 *
 * `patterns.graph` flow over Layer-1 public APIs only:
 *   investigate (reactLoop over repo.read)
 *   -> propose (model.object patch + draft PR tool under a Layer-1
 *      saga whose compensation is the pr.cleanup tool)
 *   -> testfix (`patterns.evaluatorOptimizer` test-fix loop: the
 *      deterministic evaluator runs the ci.test tool — an LLM judge
 *      is never used where tests can decide, cookbook §6.2)
 *   -> preview (CodeDiff UI render)
 *   -> review (HITL `approval.request`, CodeDiff preview text)
 *   -> publish (pr.create tool node, exactly once, after approval)
 * Approval denial (or exhausted tests) routes to cleanup, which rolls
 * the saga back: the draft PR is compensated away via pr.cleanup and
 * pr.create is never called. Approval cannot be skipped or relaxed by
 * publisher configuration (S-149 fixed HITL defaults).
 *
 * Honest scope: built + tested locally against fake transports only.
 * NOT published to the storefront (Portal D2/D3 not built yet).
 */
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  defineAgent,
  defineGraph,
  defineToolRef,
  defaultApprovalPolicy,
  runEvaluatorOptimizer,
  runGraph,
  runReactLoop,
  serve,
  stdioTransport,
} from "@agentstore/agent";

export const REPO = "acme/widgets";
export const PR_BUDGET_MINOR = 1500;

export const RepoReadTool = defineToolRef({
  name: "repo.read",
  idempotency: "idempotent",
  input: z.object({ path: z.string() }),
  output: z.object({ content: z.string() }),
});
export const CiTestTool = defineToolRef({
  name: "ci.test",
  idempotency: "idempotent_with_key",
  input: z.object({ diff: z.string() }),
  output: z.object({ passed: z.number().int(), failed: z.number().int(), failures: z.array(z.string()) }),
});
export const PrDraftTool = defineToolRef({
  name: "pr.draft",
  idempotency: "idempotent_with_key",
  input: z.object({ repo: z.string(), proposal: z.string(), diff: z.string() }),
  output: z.object({ url: z.string() }),
});
export const PrCreateTool = defineToolRef({
  name: "pr.create",
  idempotency: "idempotent_with_key",
  input: z.object({ repo: z.string(), proposal: z.string(), diff: z.string(), draft_url: z.string() }),
  output: z.object({ url: z.string() }),
});
export const PrCleanupTool = defineToolRef({
  name: "pr.cleanup",
  idempotency: "idempotent_with_key",
  input: z.object({ url: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

export const PrInput = z.object({ task: z.string().min(1) });
export type PrInputT = z.infer<typeof PrInput>;

export const PrOutput = z.object({
  status: z.enum(["published", "approval_denied", "tests_failed"]),
  proposal: z.string(),
  diff: z.string(),
  draftUrl: z.string(),
  prUrl: z.string(),
  approved: z.boolean(),
  testsPassed: z.boolean(),
  cleaned: z.boolean(),
});
export type PrOutputT = z.infer<typeof PrOutput>;

const PrState = z.object({
  task: z.string(),
  findings: z.string(),
  proposal: z.string(),
  diff: z.string(),
  draftUrl: z.string(),
  testsPassed: z.boolean(),
  testScore: z.number(),
  approved: z.boolean(),
  prUrl: z.string(),
  cleaned: z.boolean(),
  status: z.string(),
});
type PrStateT = z.infer<typeof PrState>;

const Proposal = z.object({ proposal: z.string(), diff: z.string() });
const Revision = z.object({ diff: z.string() });

const definition = defineGraph<PrStateT>({
  state: PrState,
  entry: "investigate",
  maxIterations: 16,
  nodes: {
    investigate: {
      kind: "step",
      run: async (c, s) => {
        const r = await runReactLoop<unknown>(c, {
          model: { tier: "balanced", prompt: `Investigate ${REPO} for this task: ${s.task}` },
          tools: [RepoReadTool],
          maxTurns: 3,
          approvalPolicy: defaultApprovalPolicy,
        });
        return { findings: typeof r.output === "string" ? r.output : JSON.stringify(r.output) };
      },
    },
    propose: {
      kind: "step",
      run: async (c, s) => {
        const out = await c.model.object({
          tier: "balanced",
          schema: Proposal,
          prompt: `Propose a concrete patch for ${REPO}.\nTask: ${s.task}\nFindings: ${s.findings}`,
        });
        // Draft/preview PR under a saga: rejecting (or failing tests)
        // later compensates it away through pr.cleanup. The final
        // publish creates the real PR from the post-testfix diff.
        const draft = await c.saga(
          "pr.draft",
          async () =>
            c.tools.call(
              PrDraftTool,
              { repo: REPO, proposal: out.proposal, diff: out.diff },
              { idempotencyKey: `${c.meta.runId}:pr.draft` },
            ),
          {
            compensate: async (result) => {
              await c.tools.call(PrCleanupTool, { url: result.url }, { idempotencyKey: `pr.cleanup:${result.url}` });
            },
          },
        );
        return { proposal: out.proposal, diff: out.diff, draftUrl: draft.url };
      },
    },
    testfix: {
      kind: "step",
      run: async (c, s) => {
        const original = s.diff;
        const res = await runEvaluatorOptimizer<string>(c, {
          generate: async (cc, critique, iteration) => {
            if (iteration === 0 || critique === undefined || critique === "" || critique === "all tests pass") return original;
            const out = await cc.model.object({
              tier: "balanced",
              schema: Revision,
              prompt: `Revise the patch addressing test failures: ${critique}\nPrevious patch:\n${original}`,
            });
            return out.diff;
          },
          evaluate: async (cc, draft) => {
            const r = await cc.tools.call(CiTestTool, { diff: draft }, { idempotencyKey: `ci.test:${draft}` });
            const total = r.passed + r.failed;
            return {
              score: total === 0 ? 0 : r.passed / total,
              critique: r.failures.length > 0 ? r.failures.join("; ") : "all tests pass",
              scores: { passed: r.passed, failed: r.failed },
            };
          },
          threshold: 1,
          maxIterations: 3,
          acceptBestOnExhaustion: true,
        });
        return {
          testsPassed: res.passed,
          testScore: res.score,
          diff: res.draft,
          status: res.passed ? "tests_passed" : "tests_failed",
        };
      },
    },
    decide: {
      kind: "router",
      route: (s) => (s.testsPassed ? "preview" : "cleanup"),
    },
    preview: {
      kind: "step",
      run: async (c, s) => {
        await c.ui.render(c.ui.codeDiff(s.diff, { language: "diff" }));
        return {};
      },
    },
    review: {
      kind: "hitl",
      prompt: (s) => ({
        title: `Approve publishing a PR for ${REPO}?`,
        description: "The patch passed tests. Publishing creates the pull request.",
        preview: `Draft PR: ${s.draftUrl}\n${s.diff.slice(0, 1200)}`,
        risk: "high",
        affectedResources: [REPO],
      }),
      apply: (decision) => ({ approved: decision.decision === "approved" }),
    },
    publish: {
      kind: "step",
      run: async (c, s) => {
        const r = await c.tools.call(
          PrCreateTool,
          { repo: REPO, proposal: s.proposal, diff: s.diff, draft_url: s.draftUrl },
          { idempotencyKey: `pr.create:${s.draftUrl}` },
        );
        // Published: the draft saga must never compensate the real PR.
        c.saga.clear();
        return { prUrl: r.url, status: "published" };
      },
    },
    cleanup: {
      kind: "step",
      run: async (c, s) => {
        const reason = s.testsPassed ? "approval denied" : "tests failed";
        await c.saga.rollback(new Error(`pr draft compensation: ${reason}`));
        return { cleaned: true, status: s.testsPassed ? "approval_denied" : "tests_failed" };
      },
    },
  },
  edges: [
    { from: "investigate", to: "propose" },
    { from: "propose", to: "testfix" },
    { from: "testfix", to: "decide" },
    { from: "preview", to: "review" },
    { from: "review", to: "publish", when: (s) => s.approved },
    { from: "review", to: "cleanup", when: (s) => !s.approved },
  ],
});

export const prEngineer = defineAgent<PrInputT, PrOutputT>({
  name: "com.example.flagship-pr-engineer",
  version: "1.0.0",
  input: PrInput,
  output: PrOutput,
  tiers: ["balanced"],
  tools: [RepoReadTool, CiTestTool, PrDraftTool, PrCreateTool, PrCleanupTool],
  async run(ctx) {
    const state = await runGraph<PrStateT>(ctx, definition, {
      task: ctx.input.task,
      findings: "",
      proposal: "",
      diff: "",
      draftUrl: "",
      testsPassed: false,
      testScore: 0,
      approved: false,
      prUrl: "",
      cleaned: false,
      status: "investigating",
    }, { budget: { amountMinor: PR_BUDGET_MINOR } });
    const status: PrOutputT["status"] =
      state.status === "published" ? "published" : state.status === "tests_failed" ? "tests_failed" : "approval_denied";
    return {
      status,
      proposal: state.proposal,
      diff: state.diff,
      draftUrl: state.draftUrl,
      prUrl: state.prUrl,
      approved: state.approved,
      testsPassed: state.testsPassed,
      cleaned: state.cleaned,
    };
  },
});

export async function main(): Promise<void> {
  await serve(prEngineer, stdioTransport(), { capabilities: ["durable_replay", "ui"] });
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  await main();
}
