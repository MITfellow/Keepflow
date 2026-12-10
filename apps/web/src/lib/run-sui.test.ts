import { describe, expect, it } from "vitest";
import {
  buildStepTree,
  deriveSuiHints,
  flattenVisibleSteps,
  stepMetaFromEvents,
  toolCostsByStep,
  type SuiStepInput,
} from "./run-sui";

describe("deriveSuiHints", () => {
  it("derives a sleeping wake countdown from wake_at (ISO and epoch)", () => {
    const iso = deriveSuiHints([
      { type: "run.waiting", wait_kind: "sleeping", wake_at: "2026-01-01T00:00:30.000Z", reason: "Backoff" },
    ]);
    expect(iso.waitKind).toBe("sleeping");
    expect(iso.wakeAtMs).toBe(Date.parse("2026-01-01T00:00:30.000Z"));
    expect(iso.waitReason).toBe("Backoff");

    const epoch = deriveSuiHints([{ type: "x", status: "sleeping", wakeAt: 1767225600 }]);
    expect(epoch.wakeAtMs).toBe(1767225600000);
  });

  it("derives waiting_signal name + manual permission when present", () => {
    const hints = deriveSuiHints([
      { type: "signal.wait", wait_kind: "waiting_signal", signal_name: "deploy-done", can_send_signal: true },
    ]);
    expect(hints.waitKind).toBe("waiting_signal");
    expect(hints.signalName).toBe("deploy-done");
    expect(hints.canSendSignal).toBe(true);
  });

  it("clears waiting/paused state when the run resumes or finishes", () => {
    const hints = deriveSuiHints([
      { type: "run.paused", status: "paused" },
      { type: "run.resumed", status: "running" },
    ]);
    expect(hints.paused).toBe(false);
    expect(hints.waitKind).toBeUndefined();
  });

  it("reads budget cap and child costs tolerantly, inventing nothing when absent", () => {
    const hints = deriveSuiHints([
      {
        type: "budget.update",
        budget_cap_minor: 5000,
        child_costs: [{ run_id: "child-1", cost_minor: 120 }, { label: "Child B", costMinor: 30 }],
      },
    ]);
    expect(hints.budgetCapMinor).toBe(5000);
    expect(hints.childCosts).toEqual([
      { label: "child-1", amountMinor: 120 },
      { label: "Child B", amountMinor: 30 },
    ]);

    const empty = deriveSuiHints([{ type: "step.started", stepId: "s1" }]);
    expect(empty.budgetCapMinor).toBeUndefined();
    expect(empty.wakeAtMs).toBeUndefined();
    expect(empty.childCosts).toEqual([]);
    expect(empty.uiComponents).toEqual([]);
  });

  it("folds ui.render replace/append/update ops and drops invalid components", () => {
    const hints = deriveSuiHints([
      {
        type: "ui.render",
        op: "replace",
        component: { type: "Markdown", id: "intro", text: "v1" },
      },
      {
        type: "ui.render",
        op: "append",
        component: { type: "MetricCard", label: "Sources", value: 3 },
      },
      { type: "ui.render", op: "update", id: "intro", patch: { text: "v2" } },
      { type: "ui.render", op: "append", component: { type: "Widget", text: "nope" } },
      { type: "ui.render", params: { components: [{ type: "Callout", text: "reset" }] } },
    ]);
    expect(hints.uiComponents).toEqual([{ type: "Callout", text: "reset" }]);
  });

  it("unwraps nested {event} records from script-shaped events", () => {
    const hints = deriveSuiHints([
      { event: { type: "run.waiting", wait_kind: "waiting_input", reason: "Need a date range" } },
    ]);
    expect(hints.waitKind).toBe("waiting_input");
    expect(hints.waitReason).toBe("Need a date range");
  });
});

describe("stepMetaFromEvents", () => {
  it("reads step_path and visibility variants", () => {
    const meta = stepMetaFromEvents([
      { type: "step.started", stepId: "s1", step_path: "plan/research", visibility: "internal" },
      { type: "step.started", step_id: "s2", path: "plan", visibility: "user" },
    ]);
    expect(meta.get("s1")).toEqual({ stepPath: "plan/research", visibility: "internal" });
    expect(meta.get("s2")).toEqual({ stepPath: "plan", visibility: "user" });
  });
});

function step(partial: Partial<SuiStepInput> & { id: string }): SuiStepInput {
  return {
    title: partial.id,
    status: "completed",
    visibility: "user",
    ...partial,
  };
}

describe("buildStepTree / flattenVisibleSteps", () => {
  it("nests by step_path and keeps orphans as roots", () => {
    const tree = buildStepTree([
      step({ id: "a", stepPath: "plan" }),
      step({ id: "b", stepPath: "plan/research" }),
      step({ id: "c", stepPath: "plan/research/read" }),
      step({ id: "d", stepPath: "orphan/child" }),
      step({ id: "e" }),
    ]);
    expect(tree.map((n) => n.id)).toEqual(["a", "d", "e"]);
    expect(tree[0]?.children.map((n) => n.id)).toEqual(["b"]);
    expect(tree[0]?.children[0]?.children.map((n) => n.id)).toEqual(["c"]);
  });

  it("hides internal steps but promotes their visible children", () => {
    const tree = buildStepTree([
      step({ id: "pub", stepPath: "a" }),
      step({ id: "secret", stepPath: "a/b", visibility: "internal" }),
      step({ id: "pubchild", stepPath: "a/b/c" }),
    ]);
    const hidden = flattenVisibleSteps(tree, false);
    expect(hidden.map((n) => n.id)).toEqual(["pub"]);
    expect(hidden[0]?.children.map((n) => n.id)).toEqual(["pubchild"]);
    const shown = flattenVisibleSteps(tree, true);
    expect(shown[0]?.children.map((n) => n.id)).toEqual(["secret"]);
  });
});

describe("toolCostsByStep", () => {
  it("sums finished tool-call costs per step, skipping steps without costs", () => {
    expect(
      toolCostsByStep([
        { title: "Research", toolCalls: [{ costMinor: 4 }, { costMinor: 6 }] },
        { title: "Draft", toolCalls: [{}] },
      ]),
    ).toEqual([{ label: "Research", amountMinor: 10 }]);
  });
});
