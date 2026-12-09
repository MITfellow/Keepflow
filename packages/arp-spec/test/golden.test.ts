import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { runGolden, type GoldenScenario } from "../src/simulator/runner.js";

const goldensDir = fileURLToPath(new URL("../goldens/", import.meta.url));
const files = readdirSync(goldensDir).filter((f) => f.endsWith(".json")).sort();

function loadScenario(file: string): GoldenScenario {
  const text = readFileSync(join(goldensDir, file), "utf8");
  return JSON.parse(text) as GoldenScenario;
}

describe("golden scenarios (M1 simulator self-consistency)", () => {
  it("ships GT-1..GT-13, GT-15, GT-16 (GT-14 deferred to M2/remote ADR)", () => {
    const ids = files.map((f) => loadScenario(f).id);
    for (const required of ["GT-1", "GT-2", "GT-2-denied", "GT-3", "GT-4", "GT-5", "GT-6", "GT-7", "GT-8", "GT-9", "GT-10", "GT-11", "GT-12", "GT-13", "GT-15", "GT-16"]) {
      expect(ids, `missing golden ${required}`).toContain(required);
    }
    expect(ids).not.toContain("GT-14");
    const readme = readFileSync(join(goldensDir, "README.md"), "utf8");
    expect(readme).toContain("GT-14");
    expect(readme).toContain("remote-profile ADR");
  });

  for (const file of files) {
    const scenario = loadScenario(file);
    it(`${scenario.id} — ${scenario.title}`, async () => {
      const result = await runGolden(scenario);
      expect(result.id).toBe(scenario.id);
      expect(result.checks).toBeGreaterThan(0);
    });
  }
});
