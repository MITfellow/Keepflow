import { describe, expect, it } from "vitest";
import {
  ALLOWED_RUN_TRANSITIONS,
  RUN_STATES,
  assertRunTransition,
  canRunTransition,
  isTerminal,
} from "./lifecycle.js";
import {
  DeterministicFakeProvider,
  OpenAICompatibleProvider,
} from "./provider.js";

/** Pure M7 suites: run lifecycle table + provider abstraction. */

describe("run lifecycle", () => {
  it("transition table is exhaustive and matches the spec", () => {
    for (const from of RUN_STATES) {
      for (const to of RUN_STATES) {
        expect(canRunTransition(from, to), `${from}->${to}`).toBe(
          ALLOWED_RUN_TRANSITIONS[from].includes(to),
        );
      }
    }
    expect(canRunTransition("queued", "running")).toBe(false); // must pass starting
    expect(canRunTransition("completed", "running")).toBe(false); // terminal immutable
    expect(canRunTransition("bogus", "running")).toBe(false);
    expect(() => assertRunTransition("queued", "completed")).toThrow(/Cannot transition/);
    expect(isTerminal("completed")).toBe(true);
    expect(isTerminal("running")).toBe(false);
  });
});

describe("deterministic fake provider", () => {
  it("is reproducible: same input → same output and cost", async () => {
    const p = new DeterministicFakeProvider();
    const input = { system: "Sys", task: "Plan my week", tier: "balanced" };
    const a = await p.complete(input);
    const b = await p.complete(input);
    expect(a).toEqual(b);
    expect(a.text).toContain("Plan my week");
    expect(a.costMinor).toBeGreaterThan(0);
    expect(p.kind).toBe("deterministic-fake");
  });
});

describe("openai-compatible provider (stubbed fetch)", () => {
  it("posts chat completions with auth and prices usage in minor units", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenBody = "";
    const fetchFn = async (url: string, init?: RequestInit) => {
      seenUrl = url;
      seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? "");
      seenBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Hello from model" } }],
          usage: { prompt_tokens: 1000, completion_tokens: 500 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const p = new OpenAICompatibleProvider("https://api.example.com/v1", "sk-test", "model-x", 10, fetchFn);
    const out = await p.complete({ system: "S", task: "T", tier: "balanced" });
    expect(seenUrl).toBe("https://api.example.com/v1/chat/completions");
    expect(seenAuth).toBe("Bearer sk-test");
    expect(JSON.parse(seenBody)).toMatchObject({ model: "model-x" });
    expect(out.text).toBe("Hello from model");
    // 1500 tokens × 10 minor / 1000 = 15
    expect(out.costMinor).toBe(15);
    expect(p.kind).toBe("openai-compatible");
  });

  it("throws on non-ok responses (caller marks run failed)", async () => {
    const fetchFn = async () => new Response("nope", { status: 500 });
    const p = new OpenAICompatibleProvider("https://api.example.com/v1", "k", "m", 10, fetchFn);
    await expect(p.complete({ system: "S", task: "T", tier: "fast-small" })).rejects.toThrow(/500/);
  });
});
