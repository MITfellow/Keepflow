/**
 * Python/Go codegen entry point for @agentstore/codegen (SDK M1).
 *
 *   tsx src/gen-py-go.ts py [outDir]
 *   tsx src/gen-py-go.ts go [outDir]
 *
 * Defaults write to the committed generated trees:
 *   py -> packages/arp-spec/src/generated-py
 *   go -> packages/arp-spec/src/generated-go
 *
 * Exit codes: 0 ok · 2 generation/usage error.
 * (Package.json scripts are wired by the coordinator; this file is
 * the runnable main they can point at.)
 */
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateGo } from "./go.js";
import { CodegenError } from "./load.js";
import { generatePython } from "./py.js";

function defaultRoot(): string {
  // src/gen-py-go.ts (tsx) and dist/gen-py-go.js (built) both sit one
  // level below packages/codegen, so three levels up is the repo root.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "..");
}

async function checkLang(lang: "py" | "go", committedDir: string): Promise<number> {
  const tmp = await mkdtemp(path.join(tmpdir(), `arp-codegen-check-${lang}-`));
  try {
    if (lang === "py") await generatePython(tmp);
    else await generateGo(tmp);
    const norm = (b: Buffer): string => b.toString("utf8").replace(/\r\n/g, "\n");
    const list = async (dir: string): Promise<Map<string, string>> => {
      const out = new Map<string, string>();
      for (const name of (await readdir(dir)).sort()) {
        if (name === "__pycache__") continue;
        const full = path.join(dir, name);
        const { stat } = await import("node:fs/promises");
        if (!(await stat(full)).isFile()) continue;
        out.set(name, norm(await readFile(full)));
      }
      return out;
    };
    const committed = await list(committedDir).catch(() => new Map<string, string>());
    const fresh = await list(tmp);
    const drift: string[] = [];
    for (const name of fresh.keys()) {
      if (!committed.has(name)) drift.push(`missing (generated but not committed): ${name}`);
      else if (committed.get(name) !== fresh.get(name)) drift.push(`differs from committed: ${name}`);
    }
    for (const name of committed.keys()) {
      if (!fresh.has(name)) drift.push(`extra (committed but no longer generated): ${name}`);
    }
    if (drift.length > 0) {
      console.error(`codegen: DRIFT detected (${lang}):`);
      for (const d of drift) console.error(`  ${d}`);
      return 1;
    }
    console.log(`codegen: OK — ${lang} generated files in sync.`);
    return 0;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const rest = args.filter((a) => a !== "--check");
  const [lang, outArg, ...extra] = rest;
  if ((lang !== "py" && lang !== "go") || extra.length > 0) {
    throw new CodegenError(
      "Usage: tsx src/gen-py-go.ts (py|go) [outDir] [--check]\n" +
        "  py       generate Python modules (default: packages/arp-spec/src/generated-py)\n" +
        "  go       generate Go files (default: packages/arp-spec/src/generated-go)\n" +
        "  --check  generate to a temp dir and diff against the committed tree (exit 1 on drift)",
    );
  }
  const committedDir = path.join(
    defaultRoot(),
    "packages",
    "arp-spec",
    "src",
    lang === "py" ? "generated-py" : "generated-go",
  );
  if (check) return checkLang(lang, committedDir);
  const outDir = outArg !== undefined ? path.resolve(outArg) : committedDir;
  const files =
    lang === "py" ? await generatePython(outDir) : await generateGo(outDir);
  for (const name of files) {
    console.log(`codegen: generated ${name}`);
  }
  console.log(`codegen: wrote ${files.length} file(s) to ${outDir}.`);
  return 0;
}

main().then(
  (code) => {
    process.exit(code);
  },
  (err: unknown) => {
    if (err instanceof CodegenError) {
      console.error(`codegen: ${err.message}`);
    } else {
      console.error(`codegen: ${(err as Error).message}`);
    }
    process.exit(2);
  },
);
