/**
 * `agentstore upgrade` codemod runner (SDK M7, docs/sdk/08-compat-policy.md
 * §6.3–§6.4).
 *
 * The CLI's `agent upgrade` verb is wired by the coordinator in cli.ts
 * dispatch; this module is the callable core it should invoke:
 *
 *   const result = await runUpgrade({
 *     targetDir: ".",
 *     ...(dryRun flags parsed by the CLI)...,
 *     io: { stdout: (t) => ... },
 *   });
 *
 * Behaviour:
 * - Walks targetDir recursively (sorted order; node_modules/.git/dist/
 *   build/coverage/__pycache__/.next/.agentstore skipped; symlinks
 *   skipped) over .ts/.tsx/.js/.jsx/.mjs/.cjs/.mts/.cts/.py/.pyi files.
 * - Applies the selected codemods in registry order. `codemodIds`
 *   omitted = all built-ins; unknown ids are a typed error listing the
 *   known ids (never a silent no-op).
 * - Default is APPLY (dryRun omitted/false): changed files are written
 *   in place with NO backups (task decision; use --dry-run / VCS to
 *   preview/reverse, and codemods are idempotent so a second run is a
 *   no-op). With dryRun:true nothing is written; per-file changes are
 *   still reported. (08 §6.3 sketches dry-run-by-default for the future
 *   `@agentstore/codemod` entrypoint; this CLI core follows the M7 task
 *   contract — flag supported, default apply.)
 * - Per-file changes are printed through `io.stdout` when provided,
 *   else console.log, and also returned in the result for tests/UI.
 * - Codemods MUST NOT edit agentstore.manifest.json generated fields
 *   (08 §6.3): manifest files are skipped, consumers re-run codegen.
 */
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { ALL_CODEMODS, type Codemod } from "./codemods/index.js";
import { CliError } from "./errors.js";

export type { Codemod } from "./codemods/index.js";

export interface UpgradeIO {
  stdout: (text: string) => void;
}

export interface RunUpgradeOptions {
  targetDir: string;
  /** Subset of codemod ids to apply; omitted = all built-ins. */
  codemodIds?: readonly string[];
  /** Preview only: report changes, write nothing. Default false (apply). */
  dryRun?: boolean;
  io?: UpgradeIO;
}

export interface FileChange {
  /** Absolute path of the changed (or would-change, when dryRun) file. */
  file: string;
  /** Codemod ids that rewrote this file, in application order. */
  codemodIds: string[];
}

export interface RunUpgradeResult {
  targetDir: string;
  dryRun: boolean;
  scannedFiles: number;
  changes: FileChange[];
  /** Absolute paths of changed files (unique, sorted). */
  changedFiles: string[];
}

const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".pyi",
]);

const SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules", ".git", "dist", "build", "coverage", "__pycache__", ".next", ".agentstore",
]);

export function listCodemods(): readonly Codemod[] {
  return [...ALL_CODEMODS];
}

function selectCodemods(codemodIds: readonly string[] | undefined): Codemod[] {
  if (codemodIds === undefined) return [...ALL_CODEMODS];
  const known = new Map(ALL_CODEMODS.map((c) => [c.id, c]));
  const selected: Codemod[] = [];
  for (const id of codemodIds) {
    const found = known.get(id);
    if (found === undefined) {
      throw new CliError(
        "invalid_argument",
        `unknown codemod "${id}". Known codemods: ${ALL_CODEMODS.map((c) => c.id).join(", ")}.`,
      );
    }
    if (!selected.includes(found)) selected.push(found);
  }
  return selected;
}

/**
 * Apply codemods to one source text (pure). Returns the new text (or
 * null when nothing changed) plus the ids that rewrote it, in order.
 * Exported for tests and for callers driving their own file walks.
 */
export function applyCodemodsToText(
  sourceText: string,
  filePath: string,
  codemods: readonly Codemod[] = ALL_CODEMODS,
): { text: string | null; applied: string[] } {
  let current = sourceText;
  const applied: string[] = [];
  for (const codemod of codemods) {
    const next = codemod.transform(current, filePath);
    if (next !== null && next !== current) {
      current = next;
      applied.push(codemod.id);
    }
  }
  return { text: applied.length > 0 ? current : null, applied };
}

async function collectSourceFiles(dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of sorted) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      await collectSourceFiles(full, out);
    } else if (entry.isFile()) {
      if (entry.name.startsWith(".")) continue;
      if (path.basename(entry.name) === "agentstore.manifest.json") continue;
      if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) out.push(full);
    }
  }
}

/** Run the selected codemods over a target directory. See module header for semantics. */
export async function runUpgrade(options: RunUpgradeOptions): Promise<RunUpgradeResult> {
  const targetDir = path.resolve(options.targetDir);
  const dryRun = options.dryRun ?? false;
  const io: UpgradeIO = options.io ?? { stdout: (t) => console.log(t) };

  let targetStat;
  try {
    targetStat = await stat(targetDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CliError("upgrade_target_not_found", `upgrade target directory not found: ${targetDir}`);
    }
    throw err;
  }
  if (!targetStat.isDirectory()) {
    throw new CliError("upgrade_target_not_found", `upgrade target is not a directory: ${targetDir}`);
  }

  const codemods = selectCodemods(options.codemodIds);
  const files: string[] = [];
  await collectSourceFiles(targetDir, files);
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const changes: FileChange[] = [];
  for (const file of files) {
    const source = await readFile(file, "utf8");
    const { text, applied } = applyCodemodsToText(source, file, codemods);
    if (text === null) continue;
    changes.push({ file, codemodIds: applied });
    const rel = path.relative(targetDir, file).split(path.sep).join("/");
    io.stdout(
      dryRun
        ? `upgrade (dry-run): would update ${rel} [${applied.join(", ")}]`
        : `upgrade: updated ${rel} [${applied.join(", ")}]`,
    );
    if (!dryRun) await writeFile(file, text, "utf8");
  }

  const changedFiles = [...new Set(changes.map((c) => c.file))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  io.stdout(
    `upgrade: ${changedFiles.length} file(s) ${dryRun ? "would change" : "changed"} (${files.length} scanned, ${codemods.length} codemod(s)${dryRun ? ", dry-run" : ""})`,
  );
  return { targetDir, dryRun, scannedFiles: files.length, changes, changedFiles };
}
