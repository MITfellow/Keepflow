/**
 * Eject-to-code v1 tests: string-generation assertions only (M6 records
 * eject as v1 skeleton; generated code is never executed by this package).
 * Asserts node ids/step names mirror the IR, conditions survive as
 * comments, output is deterministic, and no dynamic-code sink is emitted.
 */
import { describe, expect, it } from "vitest";
import { InvalidArgumentError } from "@agentstore/agent";
import { ejectToCode } from "../src/index.js";
import { G1_MODEL_TOOL, G_ALL_KINDS } from "./fixtures.js";

describe("ejectToCode", () => {
  it("mirrors a simple model+tool graph as a defineAgent skeleton", () => {
    const src = ejectToCode(G1_MODEL_TOOL);
    expect(src).toContain("defineAgent");
    expect(src).toContain("com.agentstore.studio-interpreter.ejected");
    expect(src).toContain("corpus/g1-model-tool");
    expect(src).toContain('"ir/gen"');
    expect(src).toContain('"ir/fetch"');
    expect(src).toContain("docs.fetch");
    expect(src).toContain("eject v1");
    expect(src).not.toContain("eval(");
    expect(src).not.toContain("new Function");
  });

  it("covers every node kind of the all-kinds corpus with stable step names", () => {
    const src = ejectToCode(G_ALL_KINDS);
    for (const node of G_ALL_KINDS.nodes) {
      expect(src, `step for node ${node.id}`).toContain(`"ir/${node.id}"`);
    }
    // Conditions are preserved verbatim as comments, never executed.
    expect(src).toContain('mode == "fast" && ready == true');
    expect(src).toContain("attempts == 5");
    for (const edge of G_ALL_KINDS.edges) {
      expect(src).toContain(`${edge.from} -> ${edge.to}`);
    }
    expect(src).not.toContain("eval(");
    expect(src).not.toContain("new Function");
  });

  it("is deterministic: same graph produces byte-identical source", () => {
    expect(ejectToCode(G_ALL_KINDS)).toBe(ejectToCode(G_ALL_KINDS));
    expect(ejectToCode(G1_MODEL_TOOL)).toBe(ejectToCode(G1_MODEL_TOOL));
  });

  it("rejects an invalid graph with a typed error", () => {
    expect(() =>
      ejectToCode({ id: "bad", version: "ir/1", nodes: [], edges: [], stateSchema: {} } as never),
    ).toThrow(InvalidArgumentError);
  });

  it("rejects an unsupported IR major with a typed error", () => {
    const graph = { ...G1_MODEL_TOOL, version: "ir/2" };
    expect(() => ejectToCode(graph)).toThrow(/unsupported IR version/);
  });
});
