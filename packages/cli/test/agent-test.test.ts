/**
 * `agent test` smoke: hello leg always; crash-resilience sample fences
 * mid-sleep, resumes by history replay, and requires no duplicated
 * tool effect. Instant-finish agents skip the crash leg honestly.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runAgentTests } from "../src/agent-test.js";
import { Emulator } from "../src/emulator.js";
import { HelloAgent, SleepyAgent } from "./helpers.js";

const open: Emulator[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  while (open.length > 0) await (open.pop() as Emulator).stop().catch(() => undefined);
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

function makeEmulator(): Emulator {
  const runsDir = mkdtempSync(path.join(tmpdir(), "cli-agenttest-"));
  tmpDirs.push(runsDir);
  const emulator = new Emulator({ runsDir, loadExisting: false });
  open.push(emulator);
  return emulator;
}

describe("runAgentTests", () => {
  it("sleepy agent: hello passes and crash sample resumes without duplicating the tool effect", async () => {
    const emulator = makeEmulator();
    const report = await runAgentTests({
      emulator,
      agentDef: SleepyAgent,
      sampleInput: { name: "crashy" },
      loadTestModule: async () => null,
    });
    expect(report.hello.status).toBe("passed");
    expect(report.hello.output).toEqual({ greeting: "Hello crashy", text: "crashy" });
    expect(report.crashSample.status).toBe("passed");
    expect(report.passed).toBe(true);
  }, 60_000);

  it("instant agent: hello passes, crash sample honestly skipped", async () => {
    const emulator = makeEmulator();
    const report = await runAgentTests({
      emulator,
      agentDef: HelloAgent,
      sampleInput: { name: "fast" },
      loadTestModule: async () => null,
    });
    expect(report.hello.status).toBe("passed");
    expect(report.crashSample.status).toBe("skipped");
    expect(report.crashSample.detail).toContain("before any step");
    expect(report.harnessSource).toBe("emulator-smoke");
    expect(report.passed).toBe(true);
  }, 60_000);
});
