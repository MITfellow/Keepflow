/**
 * Upgrade codemods + API snapshot gating (SDK M7).
 *
 * Codemod fixtures are before/after string pairs exercised through the
 * pure transform, plus end-to-end temp-dir runs for apply / dry-run /
 * idempotency (08 §6.4). Snapshot tests cover renderer determinism and
 * tamper detection through the injectable `checkSnapshots` generation
 * hook — real tsc/python generation is verified via the snapshot CLI
 * (`snapshot write` + `snapshot check`), not inside this unit suite.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  checkSnapshots,
  normalizeDtsText,
  renderPySnapshot,
  renderTsSnapshot,
  type SnapshotMap,
} from "../../codegen/src/snapshot.js";
import { budgetFieldRenameCodemod } from "../src/codemods/budget-field-rename.js";
import { tierAliasCanonicalizeCodemod } from "../src/codemods/tier-alias-canonicalize.js";
import {
  applyCodemodsToText,
  listCodemods,
  runUpgrade,
  type UpgradeIO,
} from "../src/upgrade.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

function makeTmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cli-upgrade-"));
  tmpDirs.push(dir);
  return dir;
}

function captureIO(): { io: UpgradeIO; out: string[] } {
  const out: string[] = [];
  return { io: { stdout: (t) => out.push(t) }, out };
}

const BUDGET_BEFORE = `// budgetCapMinorUnits in a comment stays
export function scope(opts: { budgetCapMinorUnits: number }) {
  const label = "budgetCapMinorUnits in a string stays";
  return ctx.scope({
    budget: { budgetCapMinorUnits: opts.budgetCapMinorUnits, currency: "USD" },
    budgetCapMinorUnits: 500,
  });
}
const nested = opts.budget.budgetCapMinorUnits;
const quoted = { "budgetCapMinorUnits": 42 } as const;
const other = mybudgetCapMinorUnits;
`;

const BUDGET_AFTER = `// budgetCapMinorUnits in a comment stays
export function scope(opts: { budgetMinor: number }) {
  const label = "budgetCapMinorUnits in a string stays";
  return ctx.scope({
    budget: { amountMinor: opts.budgetMinor, currency: "USD" },
    budgetMinor: 500,
  });
}
const nested = opts.budget.amountMinor;
const quoted = { "budgetMinor": 42 } as const;
const other = mybudgetCapMinorUnits;
`;

const TIER_BEFORE = `export const a = defineAgent({
  tiers: ["fast", "balanced", "reasoning"],
  run: (ctx) => ctx.model.generate({ tier: "fast", prompt: "fast prompt stays" }),
});
// tier: "fast" in a comment stays
export const b = { tier: 'reasoning', note: "tier fast stays" };
const pyLike = generate(tier="fast", tiers=["reasoning"]);
const already = { tier: "fast-small" };
`;

const TIER_AFTER = `export const a = defineAgent({
  tiers: ["fast-small", "balanced", "deep-reasoning"],
  run: (ctx) => ctx.model.generate({ tier: "fast-small", prompt: "fast prompt stays" }),
});
// tier: "fast" in a comment stays
export const b = { tier: 'deep-reasoning', note: "tier fast stays" };
const pyLike = generate(tier="fast-small", tiers=["deep-reasoning"]);
const already = { tier: "fast-small" };
`;

describe("codemod registry", () => {
  it("lists the two shipped codemods with stable ids", () => {
    expect(listCodemods().map((c) => c.id)).toEqual([
      "budget-field-rename",
      "tier-alias-canonicalize",
    ]);
  });
});

describe("budget-field-rename codemod", () => {
  it("rewrites budget-object fields to amountMinor and opts fields to budgetMinor", () => {
    expect(budgetFieldRenameCodemod.transform(BUDGET_BEFORE, "agent.ts")).toBe(BUDGET_AFTER);
  });

  it("is idempotent: its own output is a no-op", () => {
    expect(budgetFieldRenameCodemod.transform(BUDGET_AFTER, "agent.ts")).toBeNull();
  });

  it("returns null when the old field is absent", () => {
    expect(budgetFieldRenameCodemod.transform("const x = 1;\n", "agent.ts")).toBeNull();
  });
});

describe("tier-alias-canonicalize codemod", () => {
  it("canonicalises tier/tiers literals and leaves other strings/comments alone", () => {
    expect(tierAliasCanonicalizeCodemod.transform(TIER_BEFORE, "agent.ts")).toBe(TIER_AFTER);
  });

  it("is idempotent: canonical literals are not aliases", () => {
    expect(tierAliasCanonicalizeCodemod.transform(TIER_AFTER, "agent.ts")).toBeNull();
  });

  it("handles Python kwargs and lists", () => {
    const before = 'ctx.model.generate(tier="reasoning", prompt="x")\ntiers=["fast"]\n';
    expect(tierAliasCanonicalizeCodemod.transform(before, "agent.py")).toBe(
      'ctx.model.generate(tier="deep-reasoning", prompt="x")\ntiers=["fast-small"]\n',
    );
  });

  it("does not rewrite comparisons or unrelated keys", () => {
    const src = 'if (tier === "fast") {}\nconst x = beta("fast");\n';
    expect(tierAliasCanonicalizeCodemod.transform(src, "agent.ts")).toBeNull();
  });
});

describe("runUpgrade (temp dir)", () => {
  function seedProject(): string {
    const dir = makeTmp();
    writeFileSync(path.join(dir, "agent.ts"), `${BUDGET_BEFORE}\n${TIER_BEFORE}`, "utf8");
    writeFileSync(path.join(dir, "notes.txt"), 'tier: "fast" budgetCapMinorUnits\n', "utf8");
    mkdirSync(path.join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(
      path.join(dir, "node_modules", "pkg", "dep.ts"),
      'export const t = { tier: "fast" };\n',
      "utf8",
    );
    return dir;
  }

  it("dry-run reports changes and writes nothing", async () => {
    const dir = seedProject();
    const cap = captureIO();
    const result = await runUpgrade({ targetDir: dir, dryRun: true, io: cap.io });
    expect(result.changedFiles).toEqual([path.join(dir, "agent.ts")]);
    expect(result.scannedFiles).toBe(1);
    expect(readFileSync(path.join(dir, "agent.ts"), "utf8")).toBe(`${BUDGET_BEFORE}\n${TIER_BEFORE}`);
    expect(cap.out.join("\n")).toContain("dry-run");
    expect(cap.out.join("\n")).toContain("agent.ts");
  });

  it("apply writes files and a second run is a no-op (idempotent)", async () => {
    const dir = seedProject();
    const cap = captureIO();
    const first = await runUpgrade({ targetDir: dir, io: cap.io });
    expect(first.changedFiles).toEqual([path.join(dir, "agent.ts")]);
    const migrated = readFileSync(path.join(dir, "agent.ts"), "utf8");
    expect(migrated).toBe(`${BUDGET_AFTER}\n${TIER_AFTER}`);
    expect(migrated).not.toContain("budgetCapMinorUnits: opts");
    expect(cap.out.join("\n")).toContain("upgrade: updated agent.ts");

    const cap2 = captureIO();
    const second = await runUpgrade({ targetDir: dir, io: cap2.io });
    expect(second.changedFiles).toEqual([]);
    expect(second.changes).toEqual([]);
    expect(cap2.out.join("\n")).toContain("0 file(s) changed");
  });

  it("honours codemodIds filtering", async () => {
    const dir = seedProject();
    const result = await runUpgrade({
      targetDir: dir,
      codemodIds: ["tier-alias-canonicalize"],
      io: captureIO().io,
    });
    expect(result.changes[0]?.codemodIds).toEqual(["tier-alias-canonicalize"]);
    const text = readFileSync(path.join(dir, "agent.ts"), "utf8");
    expect(text).toContain('tier: "fast-small"');
    expect(text).toContain("budgetCapMinorUnits: opts");
  });

  it("rejects unknown codemod ids and missing targets with typed errors", async () => {
    const dir = seedProject();
    await expect(runUpgrade({ targetDir: dir, codemodIds: ["nope"] })).rejects.toThrow(/unknown codemod "nope"/);
    await expect(runUpgrade({ targetDir: path.join(dir, "absent") })).rejects.toThrow(/not found/);
  });

  it("applyCodemodsToText composes codemods purely", () => {
    const src = 'const o = { budgetCapMinorUnits: 1, tier: "fast" };\n';
    const { text, applied } = applyCodemodsToText(src, "agent.ts");
    expect(applied).toEqual(["budget-field-rename", "tier-alias-canonicalize"]);
    expect(text).toBe('const o = { budgetMinor: 1, tier: "fast-small" };\n');
    expect(applyCodemodsToText(text as string, "agent.ts").text).toBeNull();
  });
});

describe("snapshot rendering determinism", () => {
  const tsFilesA = {
    "src/b.d.ts": "export declare const b: number;\n",
    "src/a.d.ts": "/** doc */\nexport declare function a(): void;\n",
  };
  const tsFilesB = {
    "src/a.d.ts": "/** doc */\nexport declare function a(): void;\n",
    "src/b.d.ts": "export declare const b: number;\n",
  };

  it("renderTsSnapshot is identical regardless of input map order", () => {
    const one = renderTsSnapshot([{ packageName: "@agentstore/agent", files: tsFilesA }]);
    const two = renderTsSnapshot([{ packageName: "@agentstore/agent", files: tsFilesB }]);
    expect(one).toBe(two);
    // Regenerating the same surface twice is byte-identical.
    expect(renderTsSnapshot([{ packageName: "@agentstore/agent", files: tsFilesA }])).toBe(one);
  });

  it("normalizeDtsText strips comments but keeps string contents", () => {
    const raw = '/* gone */\nexport type U = "https://example.com"; // also gone\n';
    const norm = normalizeDtsText(raw);
    expect(norm).not.toContain("gone");
    expect(norm).toContain('"https://example.com"');
  });

  it("renderPySnapshot is identical regardless of entry/module order", () => {
    const one = renderPySnapshot({
      "pkg.b": [{ name: "z", kind: "function", signature: "def z() -> None" }],
      "pkg.a": [
        { name: "B", kind: "class", signature: "class B" },
        { name: "a", kind: "function", signature: "def a(x: int) -> None" },
      ],
    });
    const two = renderPySnapshot({
      "pkg.a": [
        { name: "a", kind: "function", signature: "def a(x: int) -> None" },
        { name: "B", kind: "class", signature: "class B" },
      ],
      "pkg.b": [{ name: "z", kind: "function", signature: "def z() -> None" }],
    });
    expect(one).toBe(two);
    expect(renderPySnapshot({
      "pkg.a": [
        { name: "a", kind: "function", signature: "def a(x: int) -> None" },
        { name: "B", kind: "class", signature: "class B" },
      ],
      "pkg.b": [{ name: "z", kind: "function", signature: "def z() -> None" }],
    })).toBe(one);
  });
});

describe("checkSnapshots drift detection (injected generation)", () => {
  function fakeSnapshots(): SnapshotMap {
    return new Map([
      ["sdk-ts.api.md", "# TS\n\nexport declare const a: number;\n"],
      ["sdk-py.api.md", "# PY\n\n- function: `def a() -> None`\n"],
    ]);
  }

  it("reports no drift for matching committed files", async () => {
    const etc = makeTmp();
    for (const [name, text] of fakeSnapshots()) writeFileSync(path.join(etc, name), text, "utf8");
    const result = await checkSnapshots({ etcDir: etc, generate: () => fakeSnapshots() });
    expect(result.drift).toEqual([]);
    expect(result.details).toEqual([]);
  });

  it("detects a tampered committed file and names the first differing line", async () => {
    const etc = makeTmp();
    for (const [name, text] of fakeSnapshots()) writeFileSync(path.join(etc, name), text, "utf8");
    writeFileSync(path.join(etc, "sdk-ts.api.md"), "# TS\n\nexport declare const TAMPERED: number;\n", "utf8");
    const result = await checkSnapshots({ etcDir: etc, generate: () => fakeSnapshots() });
    expect(result.drift).toEqual(["sdk-ts.api.md"]);
    expect(result.details[0]).toMatchObject({ file: "sdk-ts.api.md", kind: "differs", line: 3 });
    expect(result.details[0]?.committed).toContain("TAMPERED");
  });

  it("reports missing committed snapshots as drift", async () => {
    const etc = makeTmp();
    const result = await checkSnapshots({ etcDir: etc, generate: () => fakeSnapshots() });
    expect(result.drift).toEqual(["sdk-py.api.md", "sdk-ts.api.md"]);
    expect(result.details.every((d) => d.kind === "missing")).toBe(true);
  });
});
