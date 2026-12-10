/**
 * Agent input/output schema contract tests: the IR graph is validated
 * against the arp-spec generated `AgentIrSchema` (exported from
 * `@agentstore/arp-spec`; there is no `AgentIrGraphSchema` export), and
 * `hooks` is rejected at the boundary (hooks are programmatic only).
 */
import { describe, expect, it } from "vitest";
import { InvalidArgumentError } from "@agentstore/agent";
import {
  StudioInterpreterInputSchema,
  createStudioInterpreter,
  studioInterpreter,
} from "../src/index.js";
import { G1_MODEL_TOOL } from "./fixtures.js";

describe("StudioInterpreterInputSchema", () => {
  it("accepts a valid graph + initial input", () => {
    const parsed = StudioInterpreterInputSchema.safeParse({ graph: G1_MODEL_TOOL, input: { topic: "x" } });
    expect(parsed.success).toBe(true);
  });

  it("rejects a present `hooks` field (hooks?: never, programmatic only)", () => {
    const parsed = StudioInterpreterInputSchema.safeParse({
      graph: G1_MODEL_TOOL,
      input: {},
      hooks: { gen: async () => ({}) },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects an IR graph that fails the arp-spec schema", () => {
    expect(StudioInterpreterInputSchema.safeParse({ graph: { id: "x" }, input: {} }).success).toBe(false);
    expect(
      StudioInterpreterInputSchema.safeParse({
        graph: { ...G1_MODEL_TOOL, bogus: true },
        input: {},
      }).success,
    ).toBe(false);
  });

  it("rejects unknown top-level input fields (strict object)", () => {
    expect(
      StudioInterpreterInputSchema.safeParse({ graph: G1_MODEL_TOOL, input: {}, extra: 1 }).success,
    ).toBe(false);
  });
});

describe("createStudioInterpreter surface", () => {
  it("creates the dogfood definition with the canonical name", () => {
    expect(createStudioInterpreter().name).toBe("com.agentstore.studio-interpreter");
    expect(studioInterpreter.name).toBe("com.agentstore.studio-interpreter");
  });

  it("rejects a non-positive maxNodeExecutions at creation time", () => {
    expect(() => createStudioInterpreter({ maxNodeExecutions: 0 })).toThrow(InvalidArgumentError);
  });
});
