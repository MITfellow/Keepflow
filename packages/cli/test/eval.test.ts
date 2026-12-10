/**
 * Eval suite runner tests: fixture suite + fixture agent (in-memory
 * definition; no tsx subprocess), scripted model responses, tool-call
 * expectations, and honest failure reporting.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { Emulator } from "../src/emulator.js";
import { runEvalSuite, validateEvalSuite, type EvalSuite } from "../src/eval.js";
import { ModelAgent } from "./helpers.js";

const open: Emulator[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  while (open.length > 0) await (open.pop() as Emulator).stop().catch(() => undefined);
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

function makeEmulator(): Emulator {
  const runsDir = mkdtempSync(path.join(tmpdir(), "cli-eval-"));
  tmpDirs.push(runsDir);
  const emulator = new Emulator({ runsDir, loadExisting: false });
  open.push(emulator);
  return emulator;
}

const FIXTURE_SUITE: EvalSuite = {
  name: "fixture",
  cases: [
    {
      name: "echoes-scripted-model-text",
      input: { text: "hello" },
      modelResponses: ["scripted answer"],
      expectOutputContains: "scripted answer",
      expectToolCalls: ["text.echo"],
    },
    {
      name: "fails-on-wrong-expectation",
      input: { text: "hello" },
      modelResponses: ["something else"],
      expectOutputContains: "never appears",
    },
  ],
};

describe("validateEvalSuite", () => {
  it("accepts a minimal suite and rejects malformed shapes", () => {
    const suite = validateEvalSuite(
      { name: "s", cases: [{ name: "c", input: { a: 1 } }] },
      "inline",
    );
    expect(suite.cases).toHaveLength(1);
    expect(() => validateEvalSuite({ cases: [] }, "inline")).toThrow(/suite\.name/);
    expect(() => validateEvalSuite({ name: "s", cases: [] }, "inline")).toThrow(/cases/);
    expect(() => validateEvalSuite({ name: "s", cases: [{ input: {} }] }, "inline")).toThrow(/name/);
  });
});

describe("runEvalSuite", () => {
  it("executes cases with scripted model responses and reports pass/fail honestly", async () => {
    const emulator = makeEmulator();
    const summary = await runEvalSuite(FIXTURE_SUITE, { emulator, agentDef: ModelAgent });
    expect(summary.suite).toBe("fixture");
    expect(summary.passed).toBe(1);
    expect(summary.failed).toBe(1);
    const [first, second] = summary.cases;
    expect(first?.passed).toBe(true);
    expect(first?.toolCalls).toContain("text.echo");
    expect(first?.output).toEqual({ echo: "scripted answer" });
    expect(second?.passed).toBe(false);
    expect(second?.failures.join(" ")).toContain("never appears");
  });

  it("surfaces scripted-response exhaustion as a case failure, not a hang", async () => {
    const emulator = makeEmulator();
    const suite: EvalSuite = {
      name: "exhaustion",
      cases: [
        {
          name: "needs-two-responses",
          input: { text: "hi" },
          modelResponses: [],
          expectStatus: "failed",
        },
      ],
    };
    const summary = await runEvalSuite(suite, { emulator, agentDef: ModelAgent, timeoutMs: 15_000 });
    expect(summary.passed).toBe(1);
    expect(summary.cases[0]?.status).toBe("failed");
  });
});
