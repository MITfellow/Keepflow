/**
 * Corpus execution tests: Studio IR documents executed by the dogfood
 * interpreter against the ScriptedHost simulator (labelled test double;
 * see harness.ts). Asserts final state outputs, typed failures, and that
 * recorded step paths carry `ir/<nodeId>` per node transition.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineToolRef } from "@agentstore/agent";
import { createStudioInterpreter } from "../src/index.js";
import {
  ScriptedHost,
  failSubcode,
  runOnce,
  startHarness,
  terminalOutput,
  waitTerminal,
  waitWire,
  wireMessages,
  wireParams,
} from "./harness.js";
import {
  DIGEST_C,
  G1_MODEL_TOOL,
  G2_BRANCH,
  G3B_LOOP_EXHAUST,
  G3_LOOP,
  G4_PARALLEL,
  G5_APPROVAL_INPUT,
  G6_SLEEP_CHILD_UI_HOOK,
  G7_CODE_HOOK_MISSING,
} from "./fixtures.js";

/** Recorded step paths carry host-assigned `#<ordinal>` suffixes (and branch prefixes in parallel). */
function hasIrStep(paths: readonly string[], nodeId: string): boolean {
  const name = `ir/${nodeId}`;
  return paths.some(
    (p) => p === name || p.startsWith(`${name}#`) || p.includes(`/${name}#`) || p.endsWith(`/${name}`),
  );
}

function toolResolverFor(ids: readonly string[]) {
  return (toolId: string) => {
    if (!ids.includes(toolId)) return undefined;
    return defineToolRef({
      name: toolId,
      input: z.looseObject({}),
      output: z.looseObject({}),
      idempotency: "idempotent",
    });
  };
}

describe("corpus G1: model + tool chain", () => {
  it("model text then tool patch merge into state; steps recorded as ir/<id>", async () => {
    const agent = createStudioInterpreter({ toolResolver: toolResolverFor(["docs.fetch"]) });
    const host = new ScriptedHost({
      models: [{ content: "hello model" }],
      tools: { "docs.fetch": { result: { doc: "D1" } } },
    });
    const run = await runOnce(agent, host, { graph: G1_MODEL_TOOL, input: { topic: "x" } });
    expect(run.fail).toBeUndefined();
    expect(run.output).toEqual({ topic: "x", gen: "hello model", doc: "D1" });
    expect(hasIrStep(run.stepPaths, "gen")).toBe(true);
    expect(hasIrStep(run.stepPaths, "fetch")).toBe(true);
    expect(host.toolEffectCount("docs.fetch")).toBe(1);
    expect(host.modelCallCount).toBe(1);
  });

  it("unresolved tool fails typed: unsupported / tool_unresolved", async () => {
    const agent = createStudioInterpreter();
    const host = new ScriptedHost({ models: [{ content: "hello model" }] });
    const run = await runOnce(agent, host, { graph: G1_MODEL_TOOL, input: { topic: "x" } });
    expect(run.output).toBeUndefined();
    expect(run.fail?.["code"]).toBe("unsupported");
    expect(run.subcode).toBe("tool_unresolved");
  });
});

describe("corpus G2: branch routing (positional edges)", () => {
  const hooks = {
    yes: async () => ({ outcome: "yes" }),
    no: async () => ({ outcome: "no" }),
  };

  it("condition true selects the first edge", async () => {
    const agent = createStudioInterpreter({ codeHooks: hooks });
    const host = new ScriptedHost({});
    const run = await runOnce(agent, host, { graph: G2_BRANCH, input: { count: 3 } });
    expect(run.output).toEqual({ count: 3, check: true, outcome: "yes" });
    expect(hasIrStep(run.stepPaths, "check")).toBe(true);
    expect(hasIrStep(run.stepPaths, "yes")).toBe(true);
    expect(hasIrStep(run.stepPaths, "no")).toBe(false);
  });

  it("condition false selects the second edge", async () => {
    const agent = createStudioInterpreter({ codeHooks: hooks });
    const host = new ScriptedHost({});
    const run = await runOnce(agent, host, { graph: G2_BRANCH, input: { count: 1 } });
    expect(run.output).toEqual({ count: 1, check: false, outcome: "no" });
    expect(hasIrStep(run.stepPaths, "no")).toBe(true);
  });
});

describe("corpus G3: bounded loop from the loop head", () => {
  it("body hook runs exactly max_iterations times, then exit edge is taken", async () => {
    let incCalls = 0;
    let finishCalls = 0;
    const agent = createStudioInterpreter({
      codeHooks: {
        inc: async (_ctx, _node, state) => {
          incCalls += 1;
          return { count: (state["count"] as number) + 1 };
        },
        done: async () => {
          finishCalls += 1;
          return { outcome: "done" };
        },
      },
    });
    const host = new ScriptedHost({});
    const run = await runOnce(agent, host, { graph: G3_LOOP, input: { count: 0 } });
    expect(run.fail).toBeUndefined();
    expect(run.output).toEqual({ count: 3, guard: 4, outcome: "done" });
    expect(incCalls).toBe(3);
    expect(finishCalls).toBe(1);
    expect(hasIrStep(run.stepPaths, "guard")).toBe(true);
    expect(hasIrStep(run.stepPaths, "inc")).toBe(true);
    expect(hasIrStep(run.stepPaths, "done")).toBe(true);
  });

  it("loop without an exit edge fails typed: quota_exceeded / ir_loop_exhausted", async () => {
    let incCalls = 0;
    const agent = createStudioInterpreter({
      codeHooks: {
        inc: async (_ctx, _node, state) => {
          incCalls += 1;
          return { count: (state["count"] as number) + 1 };
        },
      },
    });
    const host = new ScriptedHost({});
    const run = await runOnce(agent, host, { graph: G3B_LOOP_EXHAUST, input: { count: 0 } });
    expect(run.output).toBeUndefined();
    expect(run.fail?.["code"]).toBe("quota_exceeded");
    expect(run.subcode).toBe("ir_loop_exhausted");
    expect(incCalls).toBe(2);
  });
});

describe("corpus G4: parallel branches via ctx.parallel", () => {
  it("both branches run, patches merge in declared order, join hook sees both outputs", async () => {
    const agent = createStudioInterpreter({
      toolResolver: toolResolverFor(["docs.left"]),
      codeHooks: {
        join: async (_ctx, _node, state) => ({
          joined: `${String(state["leftVal"])}:${String(state["right"])}`,
        }),
      },
    });
    const host = new ScriptedHost({
      models: [{ content: "R" }],
      tools: { "docs.left": { result: { leftVal: "L" } } },
    });
    const run = await runOnce(agent, host, { graph: G4_PARALLEL, input: { seed: 1 } });
    expect(run.fail).toBeUndefined();
    expect(run.output).toEqual({
      seed: 1,
      leftVal: "L",
      right: "R",
      fork: [{ leftVal: "L" }, { right: "R" }],
      joined: "L:R",
    });
    // Parallel branch steps are recorded under branch-prefixed step paths.
    expect(hasIrStep(run.stepPaths, "left")).toBe(true);
    expect(hasIrStep(run.stepPaths, "right")).toBe(true);
    expect(hasIrStep(run.stepPaths, "join")).toBe(true);
    expect(host.toolEffectCount("docs.left")).toBe(1);
  });
});

describe("corpus G5: approval + structured input", () => {
  it("approval approved, then input answers merge into state", async () => {
    const agent = createStudioInterpreter();
    const host = new ScriptedHost({});
    const h = await startHarness(agent, host, { input: { graph: G5_APPROVAL_INPUT, input: { seed: 1 } } });
    try {
      const approvalWire = await waitWire(h, "approval.request", 1);
      const params = wireParams(approvalWire);
      expect(params["preview"]).toBe("Ship it?");
      const actions = params["actions"] as Array<Record<string, unknown>>;
      expect(actions.map((a) => a["kind"])).toEqual(["approve", "deny"]);
      await h.send(host.resolveApproval(null, "approved"));
      const inputWire = await waitWire(h, "input.request", 1);
      expect(wireParams(inputWire)["input_schema"]).toBeDefined();
      await h.send(host.provideInput(null, { name: "Ada", age: 36 }));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ seed: 1, approve: "approved", name: "Ada", age: 36 });
      expect(hasIrStep(host.history.map((e) => e.step_path), "approve")).toBe(true);
      expect(hasIrStep(host.history.map((e) => e.step_path), "form")).toBe(true);
    } finally {
      await h.stop();
    }
  });

  it("approval denied is data (node-id key holds the decision), graph continues", async () => {
    const agent = createStudioInterpreter();
    const host = new ScriptedHost({});
    const h = await startHarness(agent, host, { input: { graph: G5_APPROVAL_INPUT, input: { seed: 1 } } });
    try {
      await waitWire(h, "approval.request", 1);
      await h.send(host.resolveApproval(null, "denied", "not now"));
      await waitWire(h, "input.request", 1);
      await h.send(host.provideInput(null, { name: "Bo" }));
      await waitTerminal(h);
      expect(terminalOutput(h)).toEqual({ seed: 1, approve: "denied", name: "Bo" });
    } finally {
      await h.stop();
    }
  });
});

describe("corpus G6: sleep + sub_agent + ui + code_hook", () => {
  it("durably sleeps, spawns the exact child pin, renders UI, then runs the injected hook", async () => {
    let enrichCalls = 0;
    const agent = createStudioInterpreter({
      codeHooks: {
        enrich: async () => {
          enrichCalls += 1;
          return { enriched: true };
        },
      },
    });
    const host = new ScriptedHost({});
    const h = await startHarness(agent, host, { input: { graph: G6_SLEEP_CHILD_UI_HOOK, input: { seed: 7 } } });
    try {
      const timerWire = await waitWire(h, "timer.start", 1);
      expect(wireParams(timerWire)["delay_ms"]).toBe(60000);
      await h.send(host.advanceTime(60000));
      const spawnWire = await waitWire(h, "run.spawn_child", 1);
      expect(wireParams(spawnWire)["agent_ref"]).toEqual({
        agent_id: "com.example.child",
        agent_version: "1.0.0",
        content_digest: DIGEST_C,
      });
      await h.send(host.completeChild(null, "completed", { answer: 42 }));
      await waitTerminal(h);
      expect(failSubcode(h)).toBeUndefined();
      expect(terminalOutput(h)).toEqual({
        seed: 7,
        wait: 60000,
        answer: 42,
        show: "Markdown",
        enriched: true,
      });
      expect(enrichCalls).toBe(1);
      expect(wireMessages(h, "ui.render").length).toBeGreaterThanOrEqual(1);
      const stepPaths = host.history.map((e) => e.step_path);
      expect(hasIrStep(stepPaths, "wait")).toBe(true);
      expect(hasIrStep(stepPaths, "child")).toBe(true);
      expect(hasIrStep(stepPaths, "show")).toBe(true);
      expect(hasIrStep(stepPaths, "enrich")).toBe(true);
    } finally {
      await h.stop();
    }
  });
});

describe("corpus G7: code_hook without an injected hook", () => {
  it("fails typed: unsupported / code_hook_missing", async () => {
    const agent = createStudioInterpreter();
    const host = new ScriptedHost({});
    const run = await runOnce(agent, host, { graph: G7_CODE_HOOK_MISSING, input: {} });
    expect(run.output).toBeUndefined();
    expect(run.fail?.["code"]).toBe("unsupported");
    expect(run.subcode).toBe("code_hook_missing");
  });
});
