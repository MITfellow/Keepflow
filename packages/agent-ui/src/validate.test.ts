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

  it("L-2: bounds hostile payload sizes and rejects unknown nested fields", () => {
    const many = Array.from({ length: 201 }, () => ({ type: "StatusBadge", label: "x" }));
    expect(validateAgentUi(many).ok).toBe(false);
    expect(
      validateAgentUi([{ type: "KeyValueList", items: [{ key: "k", value: 1, onclick: "evil()" }] }]).ok,
    ).toBe(false);
    const hugeRows = { type: "DataTable", columns: ["a"], rows: Array.from({ length: 501 }, () => [1]) };
    expect(validateAgentUi([hugeRows]).ok).toBe(false);
    const hugeChart = {
      type: "Chart",
      chart_type: "bar",
      data: Object.fromEntries(Array.from({ length: 65 }, (_v, i) => [`k${i}`, i])),
    };
    expect(validateAgentUi([hugeChart]).ok).toBe(false);
  });

  it("L-2: citation href is schema-gated (https credential-free or safe same-origin only)", () => {
    const withHref = (href: string) =>
      validateAgentUi([{ type: "CitationList", items: [{ label: "x", href }] }]);
    expect(withHref("https://example.com/p").ok).toBe(true);
    expect(withHref("/library/item-1").ok).toBe(true);
    expect(withHref("javascript:alert(1)").ok).toBe(false);
    expect(withHref("//evil.example/x").ok).toBe(false);
    expect(withHref("/\t/evil.example/x").ok).toBe(false);
    expect(withHref("https://user:pass@example.com").ok).toBe(false);
    // ref/kind carrier fields used by the renderer are accepted explicitly.
    expect(
      validateAgentUi([{ type: "CitationList", items: [{ label: "x", ref: "art-1", kind: "artifact" }] }]).ok,
    ).toBe(true);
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
