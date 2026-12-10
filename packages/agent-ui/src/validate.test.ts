import { describe, expect, it } from "vitest";
import {
  applyRenderOp,
  applyRenderOps,
  validateAgentUi,
  validateRenderOp,
} from "./validate";

describe("validateAgentUi", () => {
  it("accepts a valid payload covering representative catalogue types", () => {
    const result = validateAgentUi({
      ui_schema_version: 1,
      components: [
        { type: "Markdown", text: "Hello" },
        { type: "MetricCard", label: "Latency", value: 42, unit: "ms" },
        { type: "Chart", chart_type: "bar", data: { values: [1, 2], labels: ["a", "b"] } },
        { type: "CostSummary", amount_minor: 1250, currency: "USD" },
        { type: "ApprovalCard", approval_id: "appr-1", prompt: "Send it?" },
        { type: "InlineForm", form_id: "f1", fields: [{ name: "city", label: "City", type: "text" }] },
      ],
    });
    expect(result.ok).toBe(true);
  });

  it("wraps a bare component array", () => {
    const result = validateAgentUi([{ type: "StatusBadge", label: "Live" }]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.ui_schema_version).toBe(1);
  });

  it("rejects unknown component types", () => {
    const result = validateAgentUi({
      ui_schema_version: 1,
      components: [{ type: "Widget", text: "hi" }],
    });
    expect(result.ok).toBe(false);
  });

  it("rejects unknown fields on a component (closed catalogue)", () => {
    const result = validateAgentUi([
      { type: "Markdown", text: "hi", onclick: "steal()" },
    ]);
    expect(result.ok).toBe(false);
  });

  it("rejects unknown top-level fields and missing components", () => {
    expect(validateAgentUi({ ui_schema_version: 1, components: [], extra: 1 }).ok).toBe(false);
    expect(validateAgentUi({ ui_schema_version: 1 }).ok).toBe(false);
    expect(validateAgentUi("nope").ok).toBe(false);
    expect(validateAgentUi(null).ok).toBe(false);
  });

  it("rejects non-https and credentialed citation URLs", () => {
    const bad = (url: string) =>
      validateAgentUi([{ type: "CitationList", items: [{ label: "x", url }] }]);
    expect(bad("javascript:alert(1)").ok).toBe(false);
    expect(bad("http://example.com").ok).toBe(false);
    expect(bad("https://user:pass@example.com").ok).toBe(false);
    expect(bad("https://example.com/page").ok).toBe(true);
  });

  it("rejects chart_type values outside the pinned schema enum (no area on the wire)", () => {
    const result = validateAgentUi([
      { type: "Chart", chart_type: "area", data: { values: [1] } },
    ]);
    expect(result.ok).toBe(false);
  });
});

describe("applyRenderOp", () => {
  const metric = { type: "MetricCard" as const, id: "m1", label: "Latency", value: 10 };

  it("replace swaps the whole tree, append grows it", () => {
    expect(applyRenderOp([metric], { op: "replace", component: { type: "Callout", text: "hi" } }))
      .toEqual([{ type: "Callout", text: "hi" }]);
    expect(
      applyRenderOp([metric], { op: "append", component: { type: "Callout", text: "hi" } }),
    ).toHaveLength(2);
  });

  it("update merges a patch into the component with the matching id", () => {
    const next = applyRenderOp([metric], { op: "update", id: "m1", patch: { value: 99 } });
    expect(next[0]).toMatchObject({ label: "Latency", value: 99 });
  });

  it("update cannot change type/id identity via patch", () => {
    const next = applyRenderOp([metric], {
      op: "update",
      id: "m1",
      patch: { type: "Markdown", value: 5 },
    });
    expect(next[0]?.type).toBe("MetricCard");
  });

  it("drops updates that would make the component invalid (tolerant, unchanged)", () => {
    const next = applyRenderOp([metric], { op: "update", id: "m1", patch: { value: null } });
    expect(next).toEqual([metric]);
  });

  it("ignores unknown ids and invalid ops without throwing", () => {
    expect(applyRenderOp([metric], { op: "update", id: "missing", patch: { value: 1 } })).toEqual([
      metric,
    ]);
    expect(applyRenderOp([metric], { op: "explode" })).toEqual([metric]);
    expect(applyRenderOp([metric], null)).toEqual([metric]);
  });

  it("applyRenderOps folds a sequence in order", () => {
    const result = applyRenderOps([], [
      { op: "append", component: { type: "Markdown", id: "a", text: "one" } },
      { op: "update", id: "a", patch: { text: "two" } },
      { op: "append", component: { type: "ProgressBar", value: 50 } },
    ]);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ text: "two" });
    expect(validateRenderOp({ op: "replace", component: { type: "Nope" } }).ok).toBe(false);
  });
});
