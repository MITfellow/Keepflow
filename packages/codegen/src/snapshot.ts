#!/usr/bin/env node
/**
 * API surface snapshots (docs/sdk/08-compat-policy.md §5, SDK M7).
 *
 * Generates committed, deterministic surface records:
 *   etc/sdk-ts.api.md  @agentstore/agent + @agentstore/tool-server +
 *                      @agentstore/arp-spec declaration surface, produced
 *                      by `tsc --emitDeclarationOnly` per package tsconfig
 *                      (so each package's own compilerOptions — strict,
 *                      exactOptionalPropertyTypes, NodeNext — govern the
 *                      emitted declarations), comments stripped, files
 *                      sorted, paths normalised to package-relative.
 *   etc/sdk-py.api.md  agentstore_agent + agentstore_tool_server public
 *                      signatures, produced by a stdlib `ast` walk (no
 *                      imports of the walked code, no third-party deps)
 *                      executed under `python` (fallback `python3`).
 *
 * Modes (CLI, wired by the coordinator as `snapshot` / `check-snapshot`):
 *   snapshot write   regenerate + overwrite the committed files
 *   snapshot check   regenerate + diff; exit 1 on drift (changed files +
 *                    first differing line listed), exit 2 on generation
 *                    failure (missing tsc/python, tsc error, empty surface)
 *
 * Determinism: sorted file/entry order everywhere, no timestamps, no
 * absolute paths in output, line endings normalised to LF.
 *
 * This module is self-contained (node builtins only) so the CLI package
 * tests can import its pure renderers/diff without pulling codegen deps.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export class SnapshotError extends Error {
  override readonly name = "SnapshotError";
}

export const SNAPSHOT_FILE_TS = "sdk-ts.api.md";
export const SNAPSHOT_FILE_PY = "sdk-py.api.md";
export const SNAPSHOT_FILES: readonly string[] = [SNAPSHOT_FILE_TS, SNAPSHOT_FILE_PY];

export interface TsPackageTarget {
  packageName: string;
  /** Repo-relative package directory, e.g. "packages/sdk-ts". */
  dir: string;
}

export const TS_TARGETS: readonly TsPackageTarget[] = [
  { packageName: "@agentstore/agent", dir: "packages/sdk-ts" },
  { packageName: "@agentstore/tool-server", dir: "packages/tool-server-ts" },
  { packageName: "@agentstore/arp-spec", dir: "packages/arp-spec" },
];

export interface PyPackageTarget {
  distribution: string;
  /** Repo-relative `src/` root that contains the import package. */
  srcDir: string;
}

export const PY_TARGETS: readonly PyPackageTarget[] = [
  { distribution: "agentstore-agent", srcDir: "packages/sdk-py/src" },
  { distribution: "agentstore-tool-server", srcDir: "packages/tool-server-py/src" },
];

export interface PyEntry {
  name: string;
  kind: string;
  signature: string;
}

/** module dotted name -> public entries (AST dump shape). */
export type PyDump = Record<string, PyEntry[]>;

export interface SnapshotDriftDetail {
  file: string;
  kind: "missing" | "extra" | "differs";
  /** 1-based first differing line (only for "differs"). */
  line?: number;
  committed?: string;
  generated?: string;
}

export interface SnapshotCheckResult {
  /** Sorted committed snapshot file names that drift. */
  drift: string[];
  details: SnapshotDriftDetail[];
}

export type SnapshotMap = Map<string, string>;

export interface SnapshotOptions {
  /** Repo root (default: derived from this file). */
  root?: string;
  /** Directory holding the committed snapshots (default <root>/packages/codegen/etc). */
  etcDir?: string;
  /** Override tsc binary (default: first existing typescript/bin/tsc in the workspace). */
  tscBin?: string;
  /** Override python binary (default: $AGENTSTORE_SNAPSHOT_PYTHON, then python, then python3). */
  pythonBin?: string;
}

export interface CheckSnapshotsOptions extends SnapshotOptions {
  /**
   * Injectable generation (tests): produce fresh snapshot contents keyed
   * by file name instead of running tsc/python.
   */
  generate?: () => Promise<SnapshotMap> | SnapshotMap;
}

export function defaultRoot(): string {
  // src/snapshot.ts (tsx) and dist/snapshot.js (built) both sit one
  // level below packages/codegen, so three levels up is the repo root.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "..");
}

function resolveRoot(opts?: SnapshotOptions): string {
  return opts?.root !== undefined ? path.resolve(opts.root) : defaultRoot();
}

function resolveEtcDir(opts: SnapshotOptions | undefined, root: string): string {
  return opts?.etcDir !== undefined
    ? path.resolve(opts.etcDir)
    : path.join(root, "packages", "codegen", "etc");
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/* ------------------------------------------------------------------ */
/* TypeScript declarations: normalisation + rendering (pure)           */
/* ------------------------------------------------------------------ */

/**
 * Strip comments from declaration text (string-aware: `//` or `/*`
 * inside a string/template literal is preserved) and normalise
 * whitespace. `/// <reference ... />` lines are dropped entirely.
 * Comment prose is not compat surface (08 §5 / D-2 rationale), so JSDoc
 * churn must not churn the snapshot.
 */
export function normalizeDtsText(raw: string): string {
  const text = normalizeLineEndings(raw).replace(/^\uFEFF/, "");
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < text.length) {
    const ch = text[i] as string;
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += text[i + 1] as string;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      // Preserve line count so line numbers stay comparable.
      const newlines = text.slice(i, stop).split("\n").length - 1;
      out += " " + "\n".repeat(newlines);
      i = stop;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl;
      continue;
    }
    out += ch;
    i += 1;
  }
  const lines = out.split("\n").map((l) => l.replace(/[ \t]+$/, ""));
  const kept: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (/^\s*\/\/\/\s*<reference\b/.test(line)) continue;
    if (line.trim() === "") {
      blankRun += 1;
      if (blankRun > 1) continue;
    } else {
      blankRun = 0;
    }
    kept.push(line);
  }
  while (kept.length > 0 && (kept[0] as string).trim() === "") kept.shift();
  while (kept.length > 0 && (kept[kept.length - 1] as string).trim() === "") kept.pop();
  return kept.join("\n");
}

/** Deterministic count of exported declaration lines in normalised text. */
export function countExportDeclarations(normalized: string): number {
  let count = 0;
  for (const line of normalized.split("\n")) {
    if (/^\s*export\s+(declare\s+)?(abstract\s+)?(class|function|const|let|var|interface|type|enum|namespace)\b/.test(line)) {
      count += 1;
    } else if (/^\s*export\s*\{/.test(line)) {
      count += 1;
    } else if (/^\s*export\s*\*\s*(as\s+\w+\s+)?from\b/.test(line)) {
      count += 1;
    }
  }
  return count;
}

export interface TsSectionInput {
  packageName: string;
  /** Package-relative posix path ("src/errors.d.ts") -> raw .d.ts text. */
  files: Record<string, string>;
}

/**
 * Render the TS snapshot from raw declaration texts. Pure: input map
 * order is irrelevant (sections/files are sorted), so two renders of
 * the same surface are byte-identical.
 */
export function renderTsSnapshot(sections: readonly TsSectionInput[]): string {
  const sorted = [...sections].sort((a, b) => compareStrings(a.packageName, b.packageName));
  const headerCounts: string[] = [];
  const bodies: string[] = [];
  let totalSymbols = 0;
  for (const section of sorted) {
    const names = Object.keys(section.files).sort(compareStrings);
    const rendered = names.map((name) => ({
      name,
      text: normalizeDtsText(section.files[name] as string),
    }));
    const symbols = rendered.reduce((acc, f) => acc + countExportDeclarations(f.text), 0);
    totalSymbols += symbols;
    headerCounts.push(`${section.packageName} (${names.length} files, ${symbols} export declarations)`);
    const fileBlocks = rendered
      .map((f) => `### ${f.name}\n\n\`\`\`ts\n${f.text}\n\`\`\``)
      .join("\n\n");
    bodies.push(`## ${section.packageName}\n\n${fileBlocks}`);
  }
  const lines = [
    "# TypeScript API surface snapshot",
    "",
    "<!-- GENERATED by @agentstore/codegen snapshot (SDK M7, docs/sdk/08-compat-policy.md §5) — DO NOT EDIT by hand. Regenerate: pnpm --filter @agentstore/codegen snapshot ; verify: pnpm --filter @agentstore/codegen check-snapshot. Source: tsc --emitDeclarationOnly per package tsconfig; comments stripped; files sorted; paths package-relative. -->",
    "",
    `Packages: ${headerCounts.join("; ")}. Total export declarations: ${totalSymbols}.`,
    "",
    ...bodies.flatMap((b) => [b, ""]),
  ];
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

/* ------------------------------------------------------------------ */
/* Python AST dump: rendering (pure)                                   */
/* ------------------------------------------------------------------ */

function validatePyDump(value: unknown, source: string): PyDump {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SnapshotError(`${source}: python dump must be a JSON object keyed by module`);
  }
  const out: PyDump = {};
  for (const [mod, entries] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(entries)) {
      throw new SnapshotError(`${source}: module "${mod}" entries must be an array`);
    }
    const clean: PyEntry[] = [];
    for (const entry of entries) {
      const e = entry as Record<string, unknown>;
      if (
        typeof e["name"] !== "string" ||
        typeof e["kind"] !== "string" ||
        typeof e["signature"] !== "string"
      ) {
        throw new SnapshotError(`${source}: malformed entry in module "${mod}": ${JSON.stringify(entry)}`);
      }
      clean.push({ name: e["name"], kind: e["kind"], signature: e["signature"] });
    }
    out[mod] = clean;
  }
  return out;
}

export function parsePyDumpJson(text: string): PyDump {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (err) {
    throw new SnapshotError(`python dump is not valid JSON: ${(err as Error).message}`);
  }
  return validatePyDump(parsed, "python dump");
}

/**
 * Render the Python snapshot from an AST dump. Pure and order-stable:
 * modules and entries are sorted, so shuffled dumps render identically.
 */
export function renderPySnapshot(dump: PyDump): string {
  const modules = Object.keys(dump).sort(compareStrings);
  let total = 0;
  const bodies: string[] = [];
  for (const mod of modules) {
    const entries = [...(dump[mod] as PyEntry[])].sort(
      (a, b) =>
        compareStrings(a.name, b.name) ||
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.signature, b.signature),
    );
    total += entries.length;
    const lines = entries.map((e) => `- ${e.kind}: \`${e.signature.replace(/\s+/g, " ").trim()}\``);
    bodies.push(`## ${mod}\n\n${lines.join("\n")}`);
  }
  const lines = [
    "# Python API surface snapshot",
    "",
    "<!-- GENERATED by @agentstore/codegen snapshot (SDK M7, docs/sdk/08-compat-policy.md §5) — DO NOT EDIT by hand. Regenerate: pnpm --filter @agentstore/codegen snapshot ; verify: pnpm --filter @agentstore/codegen check-snapshot. Source: stdlib ast walk of packages/sdk-py/src/agentstore_agent + packages/tool-server-py/src/agentstore_tool_server (no imports executed); modules/entries sorted. -->",
    "",
    `Modules: ${modules.length}. Total public entries: ${total}.`,
    "",
    ...bodies.flatMap((b) => [b, ""]),
  ];
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

/* ------------------------------------------------------------------ */
/* Diff / check (pure core + injectable generation)                    */
/* ------------------------------------------------------------------ */

function firstDifferingLine(
  a: string,
  b: string,
): { line: number; a: string | undefined; b: string | undefined } {
  const al = normalizeLineEndings(a).split("\n");
  const bl = normalizeLineEndings(b).split("\n");
  const n = Math.max(al.length, bl.length);
  for (let i = 0; i < n; i += 1) {
    if (al[i] !== bl[i]) return { line: i + 1, a: al[i], b: bl[i] };
  }
  return { line: 0, a: undefined, b: undefined };
}

export function diffSnapshots(
  committed: SnapshotMap,
  generated: SnapshotMap,
): SnapshotCheckResult {
  const drift: string[] = [];
  const details: SnapshotDriftDetail[] = [];
  const names = [...new Set([...committed.keys(), ...generated.keys()])].sort(compareStrings);
  for (const name of names) {
    const c = committed.get(name);
    const g = generated.get(name);
    if (c === undefined && g !== undefined) {
      drift.push(name);
      details.push({ file: name, kind: "missing" });
    } else if (g === undefined && c !== undefined) {
      drift.push(name);
      details.push({ file: name, kind: "extra" });
    } else if (c !== undefined && g !== undefined && normalizeLineEndings(c) !== normalizeLineEndings(g)) {
      drift.push(name);
      const d = firstDifferingLine(c, g);
      details.push({
        file: name,
        kind: "differs",
        line: d.line,
        ...(d.a !== undefined ? { committed: d.a } : {}),
        ...(d.b !== undefined ? { generated: d.b } : {}),
      });
    }
  }
  return { drift: drift.sort(compareStrings), details };
}

/**
 * Compare committed snapshots in `etcDir` against freshly generated
 * ones. `drift` lists file names; `details` carries the first differing
 * line per file. Generation is injectable for tests.
 */
export async function checkSnapshots(opts?: CheckSnapshotsOptions): Promise<SnapshotCheckResult> {
  const root = resolveRoot(opts);
  const etcDir = resolveEtcDir(opts, root);
  const committed: SnapshotMap = new Map();
  for (const name of [...SNAPSHOT_FILES].sort(compareStrings)) {
    try {
      committed.set(name, await readFile(path.join(etcDir, name), "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  const generated =
    opts?.generate !== undefined ? await opts.generate() : await generateSnapshots({ root, ...(opts?.tscBin !== undefined ? { tscBin: opts.tscBin } : {}), ...(opts?.pythonBin !== undefined ? { pythonBin: opts.pythonBin } : {}) });
  return diffSnapshots(committed, generated);
}

/* ------------------------------------------------------------------ */
/* Generation: tsc declaration emit                                    */
/* ------------------------------------------------------------------ */

function tscCandidates(root: string): string[] {
  return [
    path.join(root, "node_modules", "typescript", "bin", "tsc"),
    path.join(root, "packages", "codegen", "node_modules", "typescript", "bin", "tsc"),
    path.join(root, "packages", "sdk-ts", "node_modules", "typescript", "bin", "tsc"),
    path.join(root, "packages", "arp-spec", "node_modules", "typescript", "bin", "tsc"),
    path.join(root, "packages", "tool-server-ts", "node_modules", "typescript", "bin", "tsc"),
    path.join(root, "apps", "api", "node_modules", "typescript", "bin", "tsc"),
  ];
}

export function resolveTscBin(root: string, override?: string): string {
  if (override !== undefined) {
    if (!existsSync(override)) throw new SnapshotError(`tsc binary not found: ${override}`);
    return override;
  }
  const candidates = tscCandidates(path.resolve(root));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new SnapshotError(
    `typescript compiler not found (looked for typescript/bin/tsc under: ${candidates.join(", ")}). Run pnpm install first.`,
  );
}

async function listDtsFiles(dir: string, base: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await listDtsFiles(full, base, out);
    else if (e.isFile() && e.name.endsWith(".d.ts")) out.push(toPosix(path.relative(base, full)));
  }
}

async function generateTsSnapshot(root: string, tscBin: string): Promise<string> {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), "agentstore-snapshot-ts-"));
  try {
    const sections: TsSectionInput[] = [];
    for (const target of TS_TARGETS) {
      const tsconfig = path.join(root, target.dir, "tsconfig.json");
      const outDir = path.join(tmpRoot, target.packageName.replace(/^@/, "").replace(/\//g, "-"));
      try {
        execFileSync(
          process.execPath,
          [
            tscBin,
            "-p",
            tsconfig,
            "--noEmit",
            "false",
            "--declaration",
            "--emitDeclarationOnly",
            "--declarationMap",
            "false",
            "--sourceMap",
            "false",
            "--outDir",
            outDir,
          ],
          { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
        );
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        const detail = [e.stdout ?? "", e.stderr ?? ""].join("\n").trim().slice(0, 4000);
        throw new SnapshotError(
          `tsc declaration emit failed for ${target.packageName} (${target.dir}/tsconfig.json): ${detail || e.message || String(err)}`,
        );
      }
      // Package tsconfigs set rootDir to the repo root, so emit mirrors
      // the repo tree: <outDir>/packages/<dir>/src/**/*.d.ts. Only the
      // package's own src/ is public surface (test emit and cross-package
      // dependency emit are filtered out).
      const prefix = `${target.dir}/src/`;
      const found: string[] = [];
      await listDtsFiles(outDir, outDir, found);
      const files: Record<string, string> = {};
      for (const rel of found.sort(compareStrings)) {
        if (!rel.startsWith(prefix)) continue;
        const key = rel.slice(`${target.dir}/`.length);
        files[key] = await readFile(path.join(outDir, ...rel.split("/")), "utf8");
      }
      if (Object.keys(files).length === 0) {
        throw new SnapshotError(
          `tsc declaration emit produced no declarations under ${prefix} for ${target.packageName} — refusing to snapshot an empty surface`,
        );
      }
      sections.push({ packageName: target.packageName, files });
    }
    return renderTsSnapshot(sections);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

/* ------------------------------------------------------------------ */
/* Generation: python AST dump                                         */
/* ------------------------------------------------------------------ */

const PY_SCRIPT_LINES: readonly string[] = [
  "import ast, json, sys",
  "MAXLEN = 400",
  "def clean(s):",
  "    s = ' '.join(str(s).split())",
  "    return s[:MAXLEN] + '...[truncated]' if len(s) > MAXLEN else s",
  "def unparse(node):",
  "    try:",
  "        return ast.unparse(node)",
  "    except Exception:",
  "        return '<unparseable>'",
  "def sig_args(args):",
  "    parts = []",
  "    pos = list(getattr(args, 'posonlyargs', [])) + list(args.args)",
  "    defaults = [None] * (len(pos) - len(args.defaults)) + list(args.defaults)",
  "    for a, d in zip(pos, defaults):",
  "        s = a.arg",
  "        if a.annotation is not None:",
  "            s += ': ' + unparse(a.annotation)",
  "        if d is not None:",
  "            s += '=' + unparse(d)",
  "        parts.append(s)",
  "    if args.vararg is not None:",
  "        s = '*' + args.vararg.arg",
  "        if args.vararg.annotation is not None:",
  "            s += ': ' + unparse(args.vararg.annotation)",
  "        parts.append(s)",
  "    elif args.kwonlyargs:",
  "        parts.append('*')",
  "    for a, d in zip(args.kwonlyargs, args.kw_defaults):",
  "        s = a.arg",
  "        if a.annotation is not None:",
  "            s += ': ' + unparse(a.annotation)",
  "        if d is not None:",
  "            s += '=' + unparse(d)",
  "        parts.append(s)",
  "    if args.kwarg is not None:",
  "        s = '**' + args.kwarg.arg",
  "        if args.kwarg.annotation is not None:",
  "            s += ': ' + unparse(args.kwarg.annotation)",
  "        parts.append(s)",
  "    return ', '.join(parts)",
  "def func_sig(node):",
  "    prefix = 'async def' if isinstance(node, ast.AsyncFunctionDef) else 'def'",
  "    decs = [unparse(d) for d in getattr(node, 'decorator_list', [])]",
  "    head = ('@' + ' @'.join(decs) + ' ') if decs else ''",
  "    ret = ' -> ' + unparse(node.returns) if node.returns is not None else ''",
  "    return clean(head + prefix + ' ' + node.name + '(' + sig_args(node.args) + ')' + ret)",
  "DUNDER_OK = {'__init__','__new__','__aenter__','__aexit__','__enter__','__exit__','__iter__','__next__','__len__','__contains__','__getitem__','__setitem__','__delitem__','__call__','__repr__','__str__','__eq__','__hash__','__await__','__aiter__','__anext__'}",
  "def is_public(name, allow_dunder=False):",
  "    if name.startswith('__') and name.endswith('__') and len(name) > 4:",
  "        return allow_dunder or name in DUNDER_OK",
  "    return not name.startswith('_')",
  "def trunc_value(name, value):",
  "    if value is None:",
  "        return ''",
  "    return clean(unparse(value))",
  "def collect_class(node, qual, entries):",
  "    bases = ', '.join(clean(unparse(b)) for b in node.bases)",
  "    sig = 'class ' + qual + ('(' + bases + ')' if bases else '')",
  "    entries.append({'name': qual, 'kind': 'class', 'signature': clean(sig)})",
  "    for child in node.body:",
  "        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):",
  "            if is_public(child.name):",
  "                kind = 'async method' if isinstance(child, ast.AsyncFunctionDef) else 'method'",
  "                entries.append({'name': qual + '.' + child.name, 'kind': kind, 'signature': func_sig(child)})",
  "        elif isinstance(child, ast.ClassDef):",
  "            if is_public(child.name):",
  "                collect_class(child, qual + '.' + child.name, entries)",
  "        elif isinstance(child, ast.AnnAssign) and isinstance(child.target, ast.Name):",
  "            nm = child.target.id",
  "            if is_public(nm):",
  "                entries.append({'name': qual + '.' + nm, 'kind': 'attribute', 'signature': clean(qual + '.' + nm + ': ' + unparse(child.annotation))})",
  "def collect_module(path, source_root, entries):",
  "    import os",
  "    rel = os.path.relpath(path, source_root)",
  "    mod = rel[:-3] if rel.endswith('.py') else rel",
  "    mod = mod.replace(os.sep, '.')",
  "    if mod.endswith('.__init__') or mod == '__init__':",
  "        mod = mod[: -len('.__init__')] if mod.endswith('.__init__') else mod",
  "    with open(path, encoding='utf-8') as fh:",
  "        tree = ast.parse(fh.read(), filename=path)",
  "    is_init = os.path.basename(path) == '__init__.py'",
  "    for node in tree.body:",
  "        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):",
  "            if is_public(node.name):",
  "                kind = 'async function' if isinstance(node, ast.AsyncFunctionDef) else 'function'",
  "                entries.append({'name': node.name, 'kind': kind, 'signature': func_sig(node)})",
  "        elif isinstance(node, ast.ClassDef):",
  "            if is_public(node.name):",
  "                collect_class(node, node.name, entries)",
  "        elif isinstance(node, ast.Assign):",
  "            for t in node.targets:",
  "                if isinstance(t, ast.Name) and (is_public(t.id, allow_dunder=True) or t.id in ('__all__', '__version__')):",
  "                    if t.id == '__all__' and isinstance(node.value, (ast.List, ast.Tuple, ast.Set)):",
  "                        names = [clean(unparse(e)) for e in node.value.elts]",
  "                        sig = '__all__ = [' + ', '.join(names) + '] (' + str(len(names)) + ' entries)'",
  "                        entries.append({'name': t.id, 'kind': 'export-list', 'signature': clean(sig)})",
  "                    else:",
  "                        entries.append({'name': t.id, 'kind': 'variable', 'signature': clean(t.id + ' = ' + trunc_value(t.id, node.value))})",
  "        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):",
  "            nm = node.target.id",
  "            if is_public(nm, allow_dunder=True) or nm in ('__all__', '__version__'):",
  "                val = (' = ' + trunc_value(nm, node.value)) if node.value is not None else ''",
  "                entries.append({'name': nm, 'kind': 'annotated variable', 'signature': clean(nm + ': ' + unparse(node.annotation) + val)})",
  "        elif isinstance(node, ast.ImportFrom) and is_init:",
  "            for a in node.names:",
  "                nm = a.asname or a.name",
  "                if is_public(nm) and a.name != '*':",
  "                    frm = ('.' * node.level) + (node.module or '')",
  "                    entries.append({'name': nm, 'kind': 'import', 'signature': clean('from ' + frm + ' import ' + a.name + ((' as ' + a.asname) if a.asname else ''))})",
  "    return mod",
  "def main():",
  "    out = {}",
  "    for src_root in sys.argv[1:]:",
  "        if not src_root:",
  "            continue",
  "        files = []",
  "        for dirpath, dirnames, filenames in __import__('os').walk(src_root):",
  "            dirnames[:] = sorted(d for d in dirnames if d not in ('__pycache__',) and not d.startswith('.'))",
  "            for fn in sorted(filenames):",
  "                if fn.endswith('.py'):",
  "                    files.append(__import__('os').path.join(dirpath, fn))",
  "        for path in sorted(files):",
  "            entries = []",
  "            mod = collect_module(path, src_root, entries)",
  "            entries.sort(key=lambda e: (e['name'], e['kind'], e['signature']))",
  "            out[mod] = entries",
  "    sys.stdout.write(json.dumps(out, sort_keys=True, ensure_ascii=False))",
  "main()",
];

function pythonCandidates(override?: string): string[] {
  const env = process.env["AGENTSTORE_SNAPSHOT_PYTHON"];
  const list: string[] = [];
  if (override !== undefined && override !== "") list.push(override);
  else if (env !== undefined && env !== "") list.push(env);
  list.push("python", "python3");
  return [...new Set(list)];
}

function generatePyDump(root: string, override?: string): PyDump {
  const roots = PY_TARGETS.map((t) => path.join(root, t.srcDir));
  for (const r of roots) {
    if (!existsSync(r)) throw new SnapshotError(`python source root not found: ${r}`);
  }
  const script = PY_SCRIPT_LINES.join("\n");
  const errors: string[] = [];
  for (const bin of pythonCandidates(override)) {
    try {
      const stdout = execFileSync(bin, ["-c", script, ...roots], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      });
      return parsePyDumpJson(stdout);
    } catch (err) {
      const e = err as { code?: string; status?: number; stderr?: string; stdout?: string; message?: string };
      const first = String(e.stderr ?? e.stdout ?? e.message ?? err).split("\n")[0] ?? "";
      errors.push(`${bin} (exit ${e.status ?? e.code ?? "?"}): ${first}`);
    }
  }
  throw new SnapshotError(
    `python unavailable — cannot generate Python snapshot (tried: ${pythonCandidates(override).join(", ")}; errors: ${errors.join(" | ")}). CI must install the pinned Python (see docs/sdk/08-compat-policy.md Checkpoint-1: >=3.11,<3.12).`,
  );
}

function generatePySnapshot(root: string, pythonBin?: string): string {
  const dump = generatePyDump(root, pythonBin);
  const modules = Object.keys(dump);
  if (modules.length === 0) {
    throw new SnapshotError("python AST dump produced no modules — refusing to snapshot an empty surface");
  }
  return renderPySnapshot(dump);
}

/* ------------------------------------------------------------------ */
/* Top-level generate / write                                          */
/* ------------------------------------------------------------------ */

export async function generateSnapshots(opts?: SnapshotOptions): Promise<SnapshotMap> {
  const root = resolveRoot(opts);
  const tscBin = resolveTscBin(root, opts?.tscBin);
  const ts = await generateTsSnapshot(root, tscBin);
  const py = generatePySnapshot(root, opts?.pythonBin);
  const out: SnapshotMap = new Map();
  out.set(SNAPSHOT_FILE_TS, ts);
  out.set(SNAPSHOT_FILE_PY, py);
  return out;
}

/** Regenerate and overwrite the committed snapshot files. Returns written absolute paths (sorted). */
export async function writeSnapshots(
  opts?: SnapshotOptions & { generate?: () => Promise<SnapshotMap> | SnapshotMap },
): Promise<string[]> {
  const root = resolveRoot(opts);
  const etcDir = resolveEtcDir(opts, root);
  const generated =
    opts?.generate !== undefined ? await opts.generate() : await generateSnapshots({ root, ...(opts?.tscBin !== undefined ? { tscBin: opts.tscBin } : {}), ...(opts?.pythonBin !== undefined ? { pythonBin: opts.pythonBin } : {}) });
  await mkdir(etcDir, { recursive: true });
  const written: string[] = [];
  for (const name of [...generated.keys()].sort(compareStrings)) {
    const dest = path.join(etcDir, name);
    await writeFile(dest, generated.get(name) as string, "utf8");
    written.push(dest);
  }
  return written.sort(compareStrings);
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

export const SNAPSHOT_USAGE = `Usage: snapshot (write|check) [--root <dir>] [--etc-dir <dir>]
  write    regenerate etc/sdk-ts.api.md + etc/sdk-py.api.md
  check    regenerate and diff vs committed files (exit 1 on drift, 2 on generation failure)
  --write / --check are accepted as aliases for the verb.`;

export async function runSnapshotCli(argv: readonly string[]): Promise<number> {
  let mode: "write" | "check" | undefined;
  let root: string | undefined;
  let etcDir: string | undefined;
  const takeValue = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) {
      throw new SnapshotError(`${flag} requires a value\n${SNAPSHOT_USAGE}`);
    }
    return v;
  };
  try {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i] as string;
      if (arg === "write" || arg === "--write") mode = "write";
      else if (arg === "check" || arg === "--check") mode = "check";
      else if (arg === "--root") {
        root = takeValue(i, arg);
        i += 1;
      } else if (arg === "--etc-dir") {
        etcDir = takeValue(i, arg);
        i += 1;
      } else if (arg === "--help" || arg === "-h") {
        console.log(SNAPSHOT_USAGE);
        return 0;
      } else {
        throw new SnapshotError(`unknown argument "${arg}"\n${SNAPSHOT_USAGE}`);
      }
    }
    if (mode === undefined) throw new SnapshotError(`expected "write" or "check"\n${SNAPSHOT_USAGE}`);
    const resolvedRoot = root !== undefined ? path.resolve(root) : defaultRoot();
    const resolvedEtc = etcDir !== undefined ? path.resolve(etcDir) : resolveEtcDir({ root: resolvedRoot }, resolvedRoot);
    if (mode === "write") {
      const written = await writeSnapshots({ root: resolvedRoot, etcDir: resolvedEtc });
      for (const p of written) {
        const text = await readFile(p, "utf8");
        const rel = path.relative(resolvedRoot, p).split(path.sep).join("/");
        console.log(`snapshot: wrote ${rel} (${Buffer.byteLength(text, "utf8")} bytes, ${text.split("\n").length} lines)`);
      }
      return 0;
    }
    const result = await checkSnapshots({ root: resolvedRoot, etcDir: resolvedEtc });
    if (result.drift.length > 0) {
      console.error(`snapshot: DRIFT — ${result.drift.length} file(s) differ from committed snapshots:`);
      for (const d of result.details) {
        if (d.kind === "differs") {
          console.error(`  differs: ${d.file} (first difference at line ${d.line ?? "?"})`);
          if (d.committed !== undefined) console.error(`    committed: ${d.committed}`);
          if (d.generated !== undefined) console.error(`    generated: ${d.generated}`);
        } else if (d.kind === "missing") {
          console.error(`  missing (generated but not committed): ${d.file}`);
        } else {
          console.error(`  extra (committed but no longer generated): ${d.file}`);
        }
      }
      console.error("snapshot: fix by running: pnpm --filter @agentstore/codegen snapshot");
      return 1;
    }
    console.log(`snapshot: OK — ${SNAPSHOT_FILES.join(", ")} in sync.`);
    return 0;
  } catch (err) {
    console.error(`snapshot: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

const isMain = ((): boolean => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    const stripExt = (p: string): string => p.replace(/\.(ts|js|mjs|mts|cts)$/, "");
    const selfPath = stripExt(fileURLToPath(import.meta.url));
    const entryPath = stripExt(path.resolve(entry));
    if (selfPath === entryPath) return true;
    return path.basename(selfPath) === path.basename(entryPath);
  } catch {
    return false;
  }
})();

if (isMain) {
  const code = await runSnapshotCli(process.argv.slice(2));
  process.exit(code);
}
