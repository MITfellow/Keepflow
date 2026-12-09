import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  TeamValidationError,
  depthOf,
  topoSort,
  validateTeam,
  type TeamDef,
} from "./dag.js";

/** Pure DAG validation + properties (M11): cycles/fan-out/budget impossible. */

function def(partial: Partial<TeamDef> = {}): TeamDef {
  return {
    slug: "test-team",
    name: "Test Team",
    summary: "A team.",
    members: [
      { agentSlug: "a-one", role: "first" },
      { agentSlug: "b-two", role: "second" },
    ],
    edges: [{ from: "a-one", to: "b-two", handoff: "ctx" }],
    ...partial,
  };
}

function codes(err: unknown): string[] {
  if (err instanceof TeamValidationError) return err.issues.map((i) => i.code);
  throw err;
}

describe("validateTeam — rejections", () => {
  it("accepts a simple chain", () => {
    expect(() => validateTeam(def())).not.toThrow();
    expect(topoSort(def())).toEqual(["a-one", "b-two"]);
    expect(depthOf(def())).toBe(1);
  });

  it("rejects cycles and self-loops", () => {
    const cyclic = def({
      edges: [
        { from: "a-one", to: "b-two", handoff: "" },
        { from: "b-two", to: "a-one", handoff: "" },
      ],
    });
    try {
      validateTeam(cyclic);
      expect.unreachable();
    } catch (e) {
      expect(codes(e)).toContain("cycle_detected");
    }
    try {
      validateTeam(def({ edges: [{ from: "a-one", to: "a-one", handoff: "" }] }));
      expect.unreachable();
    } catch (e) {
      expect(codes(e)).toContain("edge_self_loop");
    }
  });

  it("rejects unknown edge members, duplicates, fan-out, depth, bad budget", () => {
    const cases: Array<[Partial<TeamDef>, string]> = [
      [{ edges: [{ from: "a-one", to: "ghost", handoff: "" }] }, "edge_unknown_member"],
      [{ members: [{ agentSlug: "a-one", role: "x" }, { agentSlug: "a-one", role: "y" }] }, "member_duplicate"],
      [{ budgetMinor: -5 }, "budget_invalid"],
      [{ budgetMinor: 10.5 }, "budget_invalid"],
      [{ members: [] }, "members_empty"],
      [{ slug: "Bad Slug" }, "slug_invalid"],
    ];
    for (const [partial, code] of cases) {
      try {
        validateTeam(def(partial));
        expect.unreachable(code);
      } catch (e) {
        expect(codes(e), code).toContain(code);
      }
    }

    const fanOut = def({
      members: [
        { agentSlug: "a-one", role: "hub" },
        { agentSlug: "b-two", role: "x" },
        { agentSlug: "c-three", role: "y" },
        { agentSlug: "d-four", role: "z" },
        { agentSlug: "e-five", role: "w" },
      ],
      edges: [
        { from: "a-one", to: "b-two", handoff: "" },
        { from: "a-one", to: "c-three", handoff: "" },
        { from: "a-one", to: "d-four", handoff: "" },
        { from: "a-one", to: "e-five", handoff: "" },
      ],
    });
    try {
      validateTeam(fanOut);
      expect.unreachable();
    } catch (e) {
      expect(codes(e)).toContain("fan_out_exceeded");
    }

    const deep = def({
      members: ["n1", "n2", "n3", "n4", "n5", "n6", "n7"].map((s) => ({ agentSlug: s, role: "r" })),
      edges: [
        { from: "n1", to: "n2", handoff: "" },
        { from: "n2", to: "n3", handoff: "" },
        { from: "n3", to: "n4", handoff: "" },
        { from: "n4", to: "n5", handoff: "" },
        { from: "n5", to: "n6", handoff: "" },
        { from: "n6", to: "n7", handoff: "" },
      ],
    });
    try {
      validateTeam(deep);
      expect.unreachable();
    } catch (e) {
      expect(codes(e)).toContain("depth_exceeded");
    }
  });

  it("rejects incompatible handoff schemas along a chain", () => {
    const bad = def({
      members: [
        { agentSlug: "a-one", role: "x" },
        { agentSlug: "b-two", role: "y" },
        { agentSlug: "c-three", role: "z" },
      ],
      edges: [
        {
          from: "a-one",
          to: "b-two",
          handoff: { outputSchema: { type: "object", properties: { summary: {} } } },
        },
        {
          from: "b-two",
          to: "c-three",
          handoff: { inputSchema: { type: "object", required: ["missingField"] } },
        },
      ],
    });
    try {
      validateTeam(bad);
      expect.unreachable();
    } catch (e) {
      expect(codes(e)).toContain("handoff_incompatible");
    }
  });
});

describe("DAG properties (fast-check)", () => {
  const arbGraph = fc.record({
    slugs: fc.uniqueArray(
      fc.constantFrom("a-one", "b-two", "c-three", "d-four", "e-five"),
      { minLength: 1, maxLength: 5 },
    ),
    edges: fc.array(
      fc.record({
        fromIdx: fc.integer({ min: 0, max: 4 }),
        toIdx: fc.integer({ min: 0, max: 4 }),
      }),
      { maxLength: 10 },
    ),
  }).map(({ slugs, edges }) => ({
    slugs,
    edges: edges
      .map((e) => ({ from: slugs[e.fromIdx] ?? "", to: slugs[e.toIdx] ?? "" }))
      .filter((e) => e.from && e.to && e.from !== e.to),
  }));

  it("accepted ⇒ acyclic topo order respecting every edge, within depth bound", () => {
    fc.assert(fc.property(arbGraph, ({ slugs, edges }) => {
      const candidate: TeamDef = {
        slug: "prop-team",
        name: "Prop",
        summary: "Property team.",
        members: slugs.map((s) => ({ agentSlug: s, role: "r" })),
        edges: edges.map((e) => ({ ...e, handoff: "" })),
        limits: { maxFanOut: 99, maxDepth: 99, maxNodes: 10 },
      };
      let accepted = true;
      try {
        validateTeam(candidate);
      } catch {
        accepted = false;
      }
      if (!accepted) return true;
      const order = topoSort(candidate);
      if (!order) return false;
      const pos = new Map(order.map((s, i) => [s, i]));
      const respects = edges.every((e) => (pos.get(e.from) ?? 99) < (pos.get(e.to) ?? -1));
      return respects && depthOf(candidate) >= 0;
    }));
  });

  it("self-loop always rejected", () => {
    fc.assert(fc.property(fc.constantFrom("a-one", "b-two"), (slug) => {
      const candidate = def({ edges: [{ from: slug, to: slug, handoff: "" }] });
      try {
        validateTeam(candidate);
        return false;
      } catch (e) {
        return codes(e).includes("edge_self_loop") || codes(e).includes("cycle_detected");
      }
    }));
  });
});
