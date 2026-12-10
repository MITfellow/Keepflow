/**
 * CLI surface tests: arg parsing, help, portal-verb arbitration,
 * doctor via main() with injected probes, init scaffold, and
 * codegen manifest/eject honest paths.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { flagBool, flagValue, parseArgs } from "../src/args.js";
import { main, type CliIO } from "../src/cli.js";
import { manifestFromDef, manifestFromEntryModule } from "../src/codegen.js";
import { HelloAgent } from "./helpers.js";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

function captureIO(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

function makeTmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cli-main-"));
  tmpDirs.push(dir);
  return dir;
}

describe("parseArgs", () => {
  it("parses positionals, --flag value, --flag=value, and booleans", () => {
    const parsed = parseArgs(["agent", "dev", "agent.ts", "--port", "6000", "--input={\"a\":1}", "--force"]);
    expect(parsed.positionals).toEqual(["agent", "dev", "agent.ts"]);
    expect(flagValue(parsed, "port")).toBe("6000");
    expect(flagValue(parsed, "input")).toBe('{"a":1}');
    expect(flagBool(parsed, "force")).toBe(true);
  });

  it("does not swallow a positional after a boolean flag", () => {
    const parsed = parseArgs(["agent", "init", "--force", "mydir"]);
    expect(parsed.positionals).toEqual(["agent", "init", "mydir"]);
    expect(flagBool(parsed, "force")).toBe(true);
  });
});

describe("main arbitration (ADR-0012)", () => {
  it("bare portal verbs (D7) demand their required args as typed errors — never the not-implemented stub, never the emulator", async () => {
    for (const verb of ["validate", "pack", "submit", "status", "preview-link", "test"]) {
      const { io, err } = captureIO();
      const code = await main([verb], io, { env: {} });
      expect(code).toBe(1);
      expect(err.join("\n")).toContain("invalid_argument");
      expect(err.join("\n")).not.toContain("portal_cli_not_in_m6");
      expect(err.join("\n")).toContain("usage:");
    }
    // status/preview-link/test additionally require --org even with a slug.
    for (const argv of [["status", "my-agent"], ["preview-link", "my-agent"], ["test", "my-agent"]]) {
      const { io, err } = captureIO();
      expect(await main(argv, io, { env: {} })).toBe(1);
      expect(err.join("\n")).toContain("--org");
      expect(err.join("\n")).not.toContain("portal_cli_not_in_m6");
    }
    // `agent test` stays the local emulator path (entry_not_found here), untouched by portal dispatch.
    const dir = makeTmp();
    const local = captureIO();
    expect(await main(["agent", "test", "nope.ts"], local.io, { cwd: dir, env: {} })).toBe(1);
    expect(local.err.join("\n")).toContain("entry_not_found");
  });

  it("--help and no-args print root help with exit 0; unknown commands fail", async () => {
    const a = captureIO();
    expect(await main(["--help"], a.io, {})).toBe(0);
    expect(a.out.join("\n")).toContain("agentstore agent <command>");
    const b = captureIO();
    expect(await main([], b.io, {})).toBe(0);
    const c = captureIO();
    expect(await main(["bogus"], c.io, {})).toBe(1);
    expect(c.err.join("\n")).toContain("unknown_command");
    const d = captureIO();
    expect(await main(["agent", "bogus"], d.io, {})).toBe(1);
    expect(d.err.join("\n")).toContain("unknown agent command");
  });

  it("agent doctor via main() with injected probes exits 0", async () => {
    const { io, out } = captureIO();
    const code = await main(["agent", "doctor"], io, {
      cwd: process.cwd(),
      env: {},
      probe: async (cmd) => ({
        code: 0,
        stdout: cmd === "go" ? "go version go1.22.0\n" : "Python 3.11.9\n",
        stderr: "",
      }),
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("doctor: required checks pass");
  });
});

describe("agent init", () => {
  it("scaffolds a TS project and refuses overwrites without --force", async () => {
    const dir = makeTmp();
    const target = path.join(dir, "my-agent");
    const a = captureIO();
    expect(await main(["agent", "init", target, "--lang", "ts"], a.io, { cwd: dir })).toBe(0);
    expect(existsSync(path.join(target, "agent.ts"))).toBe(true);
    expect(existsSync(path.join(target, "agentstore.manifest.json"))).toBe(true);
    expect(existsSync(path.join(target, "agent.test.ts"))).toBe(true);
    expect(existsSync(path.join(target, "README.md"))).toBe(true);

    const b = captureIO();
    expect(await main(["agent", "init", target], b.io, { cwd: dir })).toBe(1);
    expect(b.err.join("\n")).toContain("files_exist");

    const c = captureIO();
    expect(await main(["agent", "init", target, "--force"], c.io, { cwd: dir })).toBe(0);
    expect(c.out.join("\n")).toContain("overwrote");
  });

  it("scaffolds a Python project with --lang py", async () => {
    const dir = makeTmp();
    const target = path.join(dir, "py-agent");
    const a = captureIO();
    expect(await main(["agent", "init", target, "--lang", "py"], a.io, { cwd: dir })).toBe(0);
    expect(existsSync(path.join(target, "agent.py"))).toBe(true);
    const agentPy = readFileSync(path.join(target, "agent.py"), "utf8");
    expect(agentPy).toContain("agentstore_agent");
  });
});

describe("codegen", () => {
  it("manifestFromDef rejects non-Zod manual schemas honestly (no guessed schema)", async () => {
    // HelloAgent's schemas are hand-rolled SchemaLike guards, which the
    // sdk-ts Zod converter cannot read: codegen must throw, never emit
    // an invented schema. (Real zod schemas convert via zodToJsonSchema.)
    await expect(
      manifestFromDef(HelloAgent as unknown as Parameters<typeof manifestFromDef>[0]),
    ).rejects.toThrow(/unsupported|Zod/i);
  });

  it("manifestFromDef emits name/version/tools when schemas are absent", async () => {
    const manifest = await manifestFromDef({ name: "com.example.bare", version: "1.2.3", tools: [{ name: "t.one" }] });
    expect(manifest).toEqual({
      manifestVersion: 1,
      name: "com.example.bare",
      version: "1.2.3",
      tools: ["t.one"],
    });
  });

  it("manifestFromEntryModule rejects modules without an exported definition", async () => {
    await expect(manifestFromEntryModule({ nope: 1 }, "x.ts")).rejects.toThrow(/no agent definition/);
  });

  it("codegen --eject without a studio-interpreter returns the typed unavailable error", async () => {
    const dir = makeTmp();
    const ir = path.join(dir, "ir.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(ir, JSON.stringify({ name: "x" }), "utf8");
    const { io, err } = captureIO();
    // Default loader probes the workspace; in a bare checkout the
    // studio-interpreter does not exist yet, so the typed error fires.
    // (If it has landed by the time this runs, accept success instead.)
    const code = await main(["agent", "codegen", "--eject", ir], io, { cwd: dir });
    const text = [...err, ...(io as unknown as { out?: string[] }).out ?? []].join("\n");
    if (code === 1) {
      expect(err.join("\n")).toContain("studio_interpreter_unavailable");
    } else {
      expect(code).toBe(0);
      expect(text).toContain("codegen eject");
    }
  });
});
