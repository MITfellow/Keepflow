#!/usr/bin/env node
/**
 * agentstore-codegen CLI.
 *
 *   agentstore-codegen --write   (pnpm --filter @agentstore/codegen gen:ts)
 *     Regenerate packages/arp-spec/src/generated-ts/*.ts from
 *     packages/arp-spec/schemas/*.schema.json. Idempotent: re-running
 *     with unchanged schemas rewrites byte-identical files and removes
 *     stale generated files (header-marked *.ts with no schema left).
 *
 *   agentstore-codegen --check   (pnpm --filter @agentstore/codegen check:ts)
 *     Regenerate in memory and diff against the committed files.
 *     Exit 1 (drift list on stderr) when anything differs; this is the
 *     CI gate from docs/sdk/08-compat-policy.md D-1.
 *
 * Exit codes: 0 ok · 1 drift (--check only) · 2 generation/usage error.
 *
 * Overrides (used by tests and the coordinator's central re-run):
 *   --root <dir>         repo root (default: derived from this file)
 *   --schemas-dir <dir>  (env AGENTSTORE_CODEGEN_SCHEMAS_DIR)
 *   --out-dir <dir>      (env AGENTSTORE_CODEGEN_OUT_DIR)
 * Relative override paths resolve against the current working directory.
 */
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GENERATED_HEADER, GENERATED_MARKER, generateAll } from "./gen-ts.js";
import { CodegenError, loadSchemas } from "./load.js";
import { diffGenerated, formatDrift, hasDrift } from "./drift.js";

interface Options {
  mode: "write" | "check";
  root: string;
  schemasDir: string;
  outDir: string;
}

const USAGE = `Usage: agentstore-codegen (--write | --check) [--root <dir>] [--schemas-dir <dir>] [--out-dir <dir>]

  --write   regenerate packages/arp-spec/src/generated-ts from schemas
  --check   regenerate in memory and diff vs committed files (CI gate, exit 1 on drift)
  --root    repo root (default: two levels above this package)
  --schemas-dir / --out-dir
            override input/output dirs (env AGENTSTORE_CODEGEN_SCHEMAS_DIR /
            AGENTSTORE_CODEGEN_OUT_DIR also honoured; flags win)`;

function defaultRoot(): string {
  // src/cli.ts (tsx) and dist/cli.js (built) both sit one level below
  // packages/codegen, so three levels up is the repo root either way.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "..");
}

function parseArgs(argv: string[]): Options {
  let mode: "write" | "check" = "write";
  let sawMode = false;
  let root: string | undefined;
  let schemasDirArg: string | undefined;
  let outDirArg: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const nextValue = (flag: string): string => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) {
        throw new CodegenError(`${flag} requires a value\n${USAGE}`);
      }
      i += 1;
      return v;
    };
    if (arg === "--write") {
      mode = "write";
      sawMode = true;
    } else if (arg === "--check") {
      mode = "check";
      sawMode = true;
    } else if (arg === "--root") {
      root = nextValue(arg);
    } else if (arg === "--schemas-dir") {
      schemasDirArg = nextValue(arg);
    } else if (arg === "--out-dir") {
      outDirArg = nextValue(arg);
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new CodegenError(`unknown argument "${arg}"\n${USAGE}`);
    }
  }
  void sawMode;

  const resolvedRoot = root !== undefined ? path.resolve(root) : defaultRoot();
  const schemasDir =
    schemasDirArg !== undefined
      ? path.resolve(schemasDirArg)
      : process.env["AGENTSTORE_CODEGEN_SCHEMAS_DIR"] !== undefined &&
          process.env["AGENTSTORE_CODEGEN_SCHEMAS_DIR"] !== ""
        ? path.resolve(process.env["AGENTSTORE_CODEGEN_SCHEMAS_DIR"] as string)
        : path.join(resolvedRoot, "packages", "arp-spec", "schemas");
  const outDir =
    outDirArg !== undefined
      ? path.resolve(outDirArg)
      : process.env["AGENTSTORE_CODEGEN_OUT_DIR"] !== undefined &&
          process.env["AGENTSTORE_CODEGEN_OUT_DIR"] !== ""
        ? path.resolve(process.env["AGENTSTORE_CODEGEN_OUT_DIR"] as string)
        : path.join(resolvedRoot, "packages", "arp-spec", "src", "generated-ts");

  return { mode, root: resolvedRoot, schemasDir, outDir };
}

/** Read committed generated files: *.ts whose first line is our header. */
async function readCommitted(outDir: string): Promise<Map<string, string>> {
  const committed = new Map<string, string>();
  let entries: string[];
  try {
    entries = await readdir(outDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return committed;
    throw err;
  }
  for (const name of entries.filter((n) => n.endsWith(".ts")).sort()) {
    const text = await readFile(path.join(outDir, name), "utf8");
    const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
    if (firstLine === GENERATED_HEADER || firstLine.startsWith(GENERATED_MARKER)) {
      committed.set(name, text);
    }
  }
  return committed;
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));

  const index = await loadSchemas(opts.schemasDir);
  const schemaNames = index.files.map((f) => f.fileName);
  if (index.files.length === 0) {
    console.log(
      `codegen: no *.schema.json found in ${opts.schemasDir} — nothing to generate (0 schemas).`,
    );
  } else {
    console.log(
      `codegen: ${index.files.length} schema(s): ${schemaNames.join(", ")}`,
    );
  }

  const generated = generateAll(index);

  if (opts.mode === "write") {
    await mkdir(opts.outDir, { recursive: true });
    const committed = await readCommitted(opts.outDir);
    for (const [name, content] of generated) {
      await writeFile(path.join(opts.outDir, name), content, "utf8");
      console.log(`codegen: generated ${name}`);
    }
    let removed = 0;
    for (const name of committed.keys()) {
      if (!generated.has(name)) {
        await unlink(path.join(opts.outDir, name));
        console.log(`codegen: removed stale ${name}`);
        removed += 1;
      }
    }
    console.log(
      `codegen: wrote ${generated.size} file(s) to ${opts.outDir} (${removed} stale removed).`,
    );
    return 0;
  }

  const committed = await readCommitted(opts.outDir);
  const drift = diffGenerated(committed, generated);
  if (hasDrift(drift)) {
    console.error("codegen: DRIFT detected (committed generated files differ from schemas):");
    console.error(formatDrift(drift));
    console.error("codegen: fix by running: pnpm --filter @agentstore/codegen gen:ts");
    return 1;
  }
  console.log(
    `codegen: OK — ${generated.size} generated file(s) in sync with ${index.files.length} schema(s).`,
  );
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
