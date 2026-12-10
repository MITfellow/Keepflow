/**
 * replay-test over real arp-spec goldens (subset) + a synthetic
 * corrupt corpus entry. Uses the real ScriptedHost runner.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { findGoldensDir } from "../src/doctor.js";
import { defaultCorpusDir, runReplayCorpus } from "../src/replay-test.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

describe("replay-test", () => {
  it("replays two real goldens (GT-1 hello, GT-11 model happy path)", async () => {
    const corpus = defaultCorpusDir(process.cwd());
    const summary = await runReplayCorpus(corpus, {
      only: ["gt-1-hello.json", "gt-11-model-happy.json"],
    });
    expect(summary.total).toBe(2);
    expect(summary.failed).toBe(0);
    expect(summary.passed).toBe(2);
    expect(summary.results.every((r) => (r.checks ?? 0) > 0)).toBe(true);
  }, 60_000);

  it("reports a corrupt corpus entry as failed without aborting the rest", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cli-corpus-"));
    tmpDirs.push(dir);
    writeFileSync(path.join(dir, "gt-bogus.json"), JSON.stringify({ id: "GT-BOGUS", steps: [{ nonsense: true }] }), "utf8");
    writeFileSync(path.join(dir, "gt-broken.json"), "{not json", "utf8");
    const summary = await runReplayCorpus(dir);
    expect(summary.total).toBe(2);
    expect(summary.failed).toBe(2);
    expect(summary.results.every((r) => r.error !== undefined)).toBe(true);
  });

  it("finds the goldens dir from the repo root", () => {
    const found = findGoldensDir(path.join(process.cwd(), "..", ".."));
    expect(found).not.toBeNull();
  });
});
