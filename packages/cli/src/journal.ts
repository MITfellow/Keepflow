/**
 * File Journal v1 (Brief F §4.8, P2 H-6): snapshot/diff/undo over the
 * project working tree, agent-agnostic (pre-run snapshot, post-run diff).
 *
 * Layout under the session home (`$AGENTSTORE_HOME` or `~/.agentstore`):
 *   journal/<runId>/before.json   pre-run scan + copied-blob manifest
 *   journal/<runId>/blobs/<sha256>  content-addressed pre-run file copies
 *   journal/<runId>/after.json    post-run diff (changes + protectedTouched)
 *   journal/<runId>/undone.json   undo result (second undo is a no-op)
 *
 * Safety rules (ADR-0021 protected paths, deny-by-default):
 * - Protected paths (`.env*`, keys, credential dirs, ...) are NEVER read
 *   or copied. The scan records only name + size + mtime for them, which
 *   is enough to report "touched" without ever touching content.
 * - Symlinks are never followed (lstat every entry); symlinked files and
 *   directories are skipped and counted.
 * - Undo is hash-guarded: a file whose current content differs from the
 *   run's after-hash is a conflict and is left exactly as it is, so edits
 *   made by the person after the run are never silently overwritten.
 * - Files larger than MAX_FILE_BYTES are hashed (so diffs still report
 *   them) but not copied; undo lists them as unrestorable.
 * - Exceeding MAX_FILES / MAX_TOTAL_BYTES aborts capture before anything
 *   is written (typed JournalError, code `journal_budget_exceeded`).
 *
 * All IO failures surface as typed JournalError; raw fs errors never
 * escape to callers (the REPL/harness map them to honest notices).
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { Stats } from "node:fs";
import { createReadStream, createWriteStream } from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { CliError } from "./errors.js";

/** Typed journal failure (machine-readable `code`, plain-language message). */
export class JournalError extends CliError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "JournalError";
  }
}

/** Directory names never descended into (at any depth). */
export const SKIP_DIRS: readonly string[] = [
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "__pycache__",
  ".agentstore",
];

/**
 * Protected path patterns (never copied, never read). Matched against the
 * basename or any path segment (case-insensitive), so `sub/.env`,
 * `.ssh/id_rsa` and `config/aws/credentials.json` are all protected.
 */
export const PROTECTED_PATTERNS: readonly string[] = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "id_rsa*",
  "id_ed25519*",
  ".ssh/**",
  "*credentials*",
  ".aws/**",
  "*.p12",
  "*.pfx",
];

/** Per-file copy cap: larger files are hashed but not copied (undo cannot restore them). */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Total scannable bytes above which capture aborts (nothing is written). */
export const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
/** File count above which capture aborts (nothing is written). */
export const MAX_FILES = 5000;

export interface ScanEntry {
  /** Posix-style path relative to the project root. */
  path: string;
  /** Alias of `path` (kept for callers that speak in relPaths). */
  relPath: string;
  size: number;
  sha256: string;
  mode?: number;
}

/** Protected-path metadata: name/size/mtime only — content is never read. */
export interface ProtectedEntry {
  path: string;
  relPath: string;
  size: number;
  mtimeMs: number;
}

/** Result of scanProject: sorted entries plus scan metadata/counters. */
export interface ScanResult {
  /** Sorted (by relPath) scannable files. */
  entries: ScanEntry[];
  protectedEntries: ProtectedEntry[];
  /** Alias of protectedEntries (the before.json field name). */
  skippedProtected: ProtectedEntry[];
  skippedSymlinks: number;
  skippedUnsafe: number;
  skippedReadErrors: number;
  totalBytes: number;
  fileCount: number;
  root: string;
}

export interface JournalBeforeEntry {
  path: string;
  relPath: string;
  size: number;
  sha256: string;
  copied: boolean;
  skipReason?: string;
  /** Present (`"too_large"`) when the file exceeded the copy cap. */
  skipped?: string;
  mode?: number;
}

export interface JournalBefore {
  runId: string;
  projectRoot: string;
  ts: string;
  entries: JournalBeforeEntry[];
  skippedProtected: ProtectedEntry[];
  protectedEntries: ProtectedEntry[];
  skippedSymlinks: number;
  skippedUnsafe: number;
  skippedReadErrors: number;
  /** Absolute journal dirs (excluded from rescans when inside the project). */
  journalDir: string;
  journalRoot: string;
}

export type JournalChangeKind = "added" | "modified" | "deleted";

export interface JournalChange {
  path: string;
  relPath: string;
  kind: JournalChangeKind;
  beforeSha?: string;
  afterSha?: string;
  beforeSize?: number;
  afterSize?: number;
}

/** Result of diffAfter: sorted changes plus the after-scan for finalize(). */
export interface JournalDiff {
  changes: JournalChange[];
  afterScan: ScanResult;
  /** Alias of afterScan. */
  scan: ScanResult;
  entries: ScanEntry[];
  protectedEntries: ProtectedEntry[];
  skippedProtected: ProtectedEntry[];
  protectedTouched: number;
}

export interface JournalRun {
  runId: string;
  ts: string;
  changes: JournalChange[];
  protectedTouched: number;
  projectRoot?: string;
}

export interface JournalConflict {
  path: string;
  reason: string;
}

export interface JournalUndoResult {
  runId: string;
  restored: string[];
  deleted: string[];
  conflicts: JournalConflict[];
  unrestorable: string[];
  alreadyUndone?: boolean;
}

export interface JournalRunSummary {
  runId: string;
  ts: string;
  undone: boolean;
  changeCount: number;
  protectedTouched: number;
}

export interface CaptureBeforeOptions {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxFileBytes?: number;
  /** ISO timestamp for before.json (tests); defaults to now. */
  ts?: string;
  nowIso?: () => string;
}

export interface ScanProjectOptions {
  /** Absolute paths/dirs to exclude entirely (e.g. the journal dir itself). */
  excludeAbs?: readonly string[];
}

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

function isSafeRunId(id: string): boolean {
  return SAFE_ID_RE.test(id) && id !== "." && id !== "..";
}

function assertSafeRunId(runId: string): void {
  if (!isSafeRunId(runId)) {
    throw new JournalError("journal_invalid_run_id", `invalid journal run id: ${JSON.stringify(runId)}`);
  }
}

function wrapIo(op: string, err: unknown): JournalError {
  if (err instanceof JournalError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new JournalError("journal_io_error", `${op} failed: ${message}`);
}

function nowIsoDefault(): string {
  return new Date().toISOString();
}

export function journalRoot(home: string): string {
  return path.join(path.resolve(home), "journal");
}

export function journalDir(home: string, runId: string): string {
  assertSafeRunId(runId);
  return path.join(journalRoot(home), runId);
}

function blobsDir(home: string, runId: string): string {
  return path.join(journalDir(home, runId), "blobs");
}

function blobPath(home: string, runId: string, sha256: string): string {
  if (!SHA256_RE.test(sha256)) {
    throw new JournalError("journal_invalid_data", `invalid blob hash: ${JSON.stringify(sha256)}`);
  }
  return path.join(blobsDir(home, runId), sha256);
}

function toPosix(rel: string): string {
  return rel.split(path.sep).join("/");
}

function isInsideDir(dirAbs: string, targetAbs: string): boolean {
  const rel = path.relative(dirAbs, targetAbs);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function segmentMatchesPattern(segmentLower: string, patternLower: string): boolean {
  if (patternLower.endsWith("/**") || patternLower.endsWith("**")) {
    const prefix = patternLower.replace(/\/?\*\*.*$/, "");
    return prefix !== "" && segmentLower === prefix;
  }
  if (patternLower.startsWith("*") && patternLower.endsWith("*") && patternLower.length > 2) {
    return segmentLower.includes(patternLower.slice(1, -1));
  }
  if (patternLower.startsWith("*")) {
    return segmentLower.endsWith(patternLower.slice(1));
  }
  if (patternLower.endsWith("*")) {
    return segmentLower.startsWith(patternLower.slice(0, -1));
  }
  return segmentLower === patternLower;
}

/**
 * True when a project-relative posix path is protected: any segment
 * matches a PROTECTED_PATTERNS entry (covers `.env`, `.ssh/**`,
 * `*credentials*`, `id_rsa*`, `*.pem`, ... at any depth).
 */
export function isProtectedPath(relPosix: string): boolean {
  const segments = relPosix
    .replaceAll("\\", "/")
    .split("/")
    .filter((s) => s !== "" && s !== ".")
    .map((s) => s.toLowerCase());
  if (segments.length === 0) return false;
  for (const segment of segments) {
    if (segment === ".ssh" || segment === ".aws") return true;
    for (const pattern of PROTECTED_PATTERNS) {
      if (segmentMatchesPattern(segment, pattern.toLowerCase())) return true;
    }
  }
  return false;
}

function isSkippedDirPath(relPosix: string): boolean {
  return relPosix
    .split("/")
    .some((segment) => (SKIP_DIRS as readonly string[]).includes(segment));
}

async function hashFileStreaming(absPath: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(absPath) as AsyncIterable<Buffer>) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { sha256: hash.digest("hex"), size };
}

async function copyHashing(
  srcAbs: string,
  destAbs: string,
): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(createReadStream(srcAbs), tap, createWriteStream(destAbs));
  return { sha256: hash.digest("hex"), size };
}

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await stat(absPath);
    return true;
  } catch {
    return false;
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw wrapIo(`write ${path.basename(file)}`, err);
  }
}

interface ScanAccumulator {
  entries: ScanEntry[];
  protectedEntries: ProtectedEntry[];
  skippedSymlinks: number;
  skippedUnsafe: number;
  skippedReadErrors: number;
  totalBytes: number;
}

async function scanInternal(
  rootAbs: string,
  opts: ScanProjectOptions,
): Promise<ScanResult> {
  let rootStat: Stats;
  try {
    rootStat = await lstat(rootAbs);
  } catch (err) {
    throw wrapIo(`read project root ${rootAbs}`, err);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new JournalError("journal_io_error", `project root is not a readable directory: ${rootAbs}`);
  }
  const excludeAbs = (opts.excludeAbs ?? []).map((p) => path.resolve(p));
  const acc: ScanAccumulator = {
    entries: [],
    protectedEntries: [],
    skippedSymlinks: 0,
    skippedUnsafe: 0,
    skippedReadErrors: 0,
    totalBytes: 0,
  };

  const walk = async (dirAbs: string, relDir: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(dirAbs);
    } catch {
      acc.skippedReadErrors += 1;
      return;
    }
    names.sort();
    for (const name of names) {
      const abs = path.resolve(dirAbs, name);
      const relPosix = relDir === "" ? name : `${relDir}/${name}`;
      // Resolved-guard: nothing outside the root is ever touched.
      if (!isInsideDir(rootAbs, abs)) {
        acc.skippedUnsafe += 1;
        continue;
      }
      if (excludeAbs.some((excluded) => isInsideDir(excluded, abs))) {
        continue;
      }
      let entryStat: Stats;
      try {
        entryStat = await lstat(abs);
      } catch {
        acc.skippedReadErrors += 1;
        continue;
      }
      if (entryStat.isSymbolicLink()) {
        acc.skippedSymlinks += 1;
        continue;
      }
      if (entryStat.isDirectory()) {
        if ((SKIP_DIRS as readonly string[]).includes(name)) continue;
        await walk(abs, relPosix);
        continue;
      }
      if (!entryStat.isFile()) {
        acc.skippedReadErrors += 1;
        continue;
      }
      if (isProtectedPath(relPosix)) {
        // Metadata only (lstat already done): content is never read.
        acc.protectedEntries.push({
          path: relPosix,
          relPath: relPosix,
          size: entryStat.size,
          mtimeMs: entryStat.mtimeMs,
        });
        continue;
      }
      try {
        const hashed = await hashFileStreaming(abs);
        acc.entries.push({
          path: relPosix,
          relPath: relPosix,
          size: hashed.size,
          sha256: hashed.sha256,
          mode: entryStat.mode,
        });
        acc.totalBytes += hashed.size;
      } catch {
        acc.skippedReadErrors += 1;
      }
    }
  };

  await walk(rootAbs, "");
  acc.entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  acc.protectedEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    entries: acc.entries,
    protectedEntries: acc.protectedEntries,
    skippedProtected: acc.protectedEntries,
    skippedSymlinks: acc.skippedSymlinks,
    skippedUnsafe: acc.skippedUnsafe,
    skippedReadErrors: acc.skippedReadErrors,
    totalBytes: acc.totalBytes,
    fileCount: acc.entries.length,
    root: rootAbs,
  };
}

/**
 * Scan a project tree: recursive walk, lstat every entry, symlinks never
 * followed (counted), SKIP_DIRS skipped, protected files recorded by
 * name/size/mtime only (never read). Returns the sorted entries plus
 * scan metadata/counters (see ScanResult).
 */
export async function scanProject(
  root: string,
  opts: ScanProjectOptions = {},
): Promise<ScanResult> {
  return scanInternal(path.resolve(root), opts);
}

function countProtectedTouched(
  before: readonly ProtectedEntry[],
  after: readonly ProtectedEntry[],
): number {
  const afterByPath = new Map(after.map((e) => [e.path, e]));
  const beforeByPath = new Map(before.map((e) => [e.path, e]));
  let touched = 0;
  for (const pathKey of new Set([...beforeByPath.keys(), ...afterByPath.keys()])) {
    const b = beforeByPath.get(pathKey);
    const a = afterByPath.get(pathKey);
    if (b === undefined || a === undefined) {
      touched += 1; // appeared or disappeared
    } else if (b.size !== a.size || b.mtimeMs !== a.mtimeMs) {
      touched += 1;
    }
  }
  return touched;
}

type EntryLike = { path?: string; relPath?: string; size: number; sha256: string };

function entryPathOf(entry: EntryLike): string {
  return entry.path ?? entry.relPath ?? "";
}

function computeChanges(
  beforeEntries: readonly EntryLike[],
  afterEntries: readonly EntryLike[],
): JournalChange[] {
  const beforeByPath = new Map<string, EntryLike>();
  for (const e of beforeEntries) beforeByPath.set(entryPathOf(e), e);
  const afterByPath = new Map<string, EntryLike>();
  for (const e of afterEntries) afterByPath.set(entryPathOf(e), e);
  const paths = [...new Set([...beforeByPath.keys(), ...afterByPath.keys()])].sort();
  const changes: JournalChange[] = [];
  for (const p of paths) {
    if (p === "" || isProtectedPath(p) || isSkippedDirPath(p)) continue;
    const before = beforeByPath.get(p);
    const after = afterByPath.get(p);
    if (before !== undefined && after === undefined) {
      changes.push({ path: p, relPath: p, kind: "deleted", beforeSha: before.sha256, beforeSize: before.size });
    } else if (before === undefined && after !== undefined) {
      changes.push({ path: p, relPath: p, kind: "added", afterSha: after.sha256, afterSize: after.size });
    } else if (before !== undefined && after !== undefined && before.sha256 !== after.sha256) {
      changes.push({
        path: p,
        relPath: p,
        kind: "modified",
        beforeSha: before.sha256,
        afterSha: after.sha256,
        beforeSize: before.size,
        afterSize: after.size,
      });
    }
  }
  return changes;
}

/**
 * Capture the pre-run snapshot for `runId`: scan first (budgets enforced
 * before anything is written), copy each copiable file to
 * `journal/<runId>/blobs/<sha256>` (deduped by hash), then write
 * `before.json`. Throws JournalError `journal_budget_exceeded` (and
 * writes nothing) when the tree exceeds the file/byte budgets.
 */
export async function captureBefore(
  home: string,
  projectRoot: string,
  runId: string,
  opts: CaptureBeforeOptions = {},
): Promise<JournalBefore> {
  assertSafeRunId(runId);
  const homeAbs = path.resolve(home);
  const rootAbs = path.resolve(projectRoot);
  const runDir = journalDir(homeAbs, runId);
  const rootJournal = journalRoot(homeAbs);
  const excludeAbs = isInsideDir(rootAbs, rootJournal) ? [rootJournal] : [];

  const scan = await scanInternal(rootAbs, { excludeAbs });
  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const maxFileBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
  if (scan.entries.length > maxFiles) {
    throw new JournalError(
      "journal_budget_exceeded",
      `project has ${scan.entries.length} files, exceeding the journal budget of ${maxFiles}; capture aborted, no journal written`,
    );
  }
  if (scan.totalBytes > maxTotalBytes) {
    throw new JournalError(
      "journal_budget_exceeded",
      `project is ${scan.totalBytes} bytes, exceeding the journal budget of ${maxTotalBytes} bytes; capture aborted, no journal written`,
    );
  }

  const blobs = blobsDir(homeAbs, runId);
  try {
    await mkdir(blobs, { recursive: true });
  } catch (err) {
    throw wrapIo("create journal directory", err);
  }

  const entries: JournalBeforeEntry[] = [];
  try {
    for (const entry of scan.entries) {
      const rel = entry.relPath;
      if (entry.size > maxFileBytes) {
        entries.push({
          path: rel,
          relPath: rel,
          size: entry.size,
          sha256: entry.sha256,
          copied: false,
          skipReason: "too_large",
          skipped: "too_large",
          ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
        });
        continue;
      }
      const srcAbs = path.join(rootAbs, ...rel.split("/"));
      // Re-check the link bit right before reading (TOCTOU guard).
      let srcStat: Stats;
      try {
        srcStat = await lstat(srcAbs);
      } catch (err) {
        throw wrapIo(`read ${rel}`, err);
      }
      if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
        entries.push({
          path: rel,
          relPath: rel,
          size: entry.size,
          sha256: entry.sha256,
          copied: false,
          skipReason: "symlink",
        });
        continue;
      }
      const knownBlob = blobPath(homeAbs, runId, entry.sha256);
      if (await pathExists(knownBlob)) {
        entries.push({
          path: rel,
          relPath: rel,
          size: entry.size,
          sha256: entry.sha256,
          copied: true,
          ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
        });
        continue;
      }
      const tmp = path.join(blobs, `.tmp-${randomUUID()}`);
      try {
        const copied = await copyHashing(srcAbs, tmp);
        if (copied.size > maxFileBytes) {
          await rm(tmp, { force: true }).catch(() => undefined);
          entries.push({
            path: rel,
            relPath: rel,
            size: copied.size,
            sha256: copied.sha256,
            copied: false,
            skipReason: "too_large",
            skipped: "too_large",
            ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
          });
          continue;
        }
        const dest = blobPath(homeAbs, runId, copied.sha256);
        if (await pathExists(dest)) {
          await rm(tmp, { force: true }).catch(() => undefined);
        } else {
          await rename(tmp, dest);
          await chmod(dest, 0o600).catch(() => undefined); // best-effort (Windows ignores modes)
        }
        entries.push({
          path: rel,
          relPath: rel,
          size: copied.size,
          sha256: copied.sha256,
          copied: true,
          ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
        });
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => undefined);
        throw wrapIo(`copy ${rel} into journal`, err);
      }
    }
  } catch (err) {
    // No partial journal left behind on capture failure.
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    throw err instanceof JournalError ? err : wrapIo("capture journal snapshot", err);
  }

  const before: JournalBefore = {
    runId,
    projectRoot: rootAbs,
    ts: opts.ts ?? opts.nowIso?.() ?? nowIsoDefault(),
    entries,
    skippedProtected: scan.protectedEntries,
    protectedEntries: scan.protectedEntries,
    skippedSymlinks: scan.skippedSymlinks,
    skippedUnsafe: scan.skippedUnsafe,
    skippedReadErrors: scan.skippedReadErrors,
    journalDir: runDir,
    journalRoot: rootJournal,
  };
  try {
    await writeJsonAtomic(path.join(runDir, "before.json"), {
      runId: before.runId,
      projectRoot: before.projectRoot,
      ts: before.ts,
      entries: before.entries,
      skippedProtected: before.skippedProtected,
      skippedSymlinks: before.skippedSymlinks,
      skippedUnsafe: before.skippedUnsafe,
      skippedReadErrors: before.skippedReadErrors,
    });
  } catch (err) {
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  return before;
}

/**
 * Rescan the project and diff against a before snapshot. Returns the
 * sorted changes array with the after-scan attached (for finalize()).
 * Protected paths are never journaled as changes; their touch count is
 * reported via `protectedTouched` (presence/size/mtime only).
 */
export async function diffAfter(
  before: JournalBefore,
  projectRoot: string,
): Promise<JournalDiff> {
  assertSafeRunId(before.runId);
  const rootAbs = path.resolve(projectRoot);
  const excludeAbs: string[] = [];
  if (before.journalRoot !== undefined && isInsideDir(rootAbs, path.resolve(before.journalRoot))) {
    excludeAbs.push(path.resolve(before.journalRoot));
  } else if (before.journalDir !== undefined && isInsideDir(rootAbs, path.resolve(before.journalDir))) {
    excludeAbs.push(path.resolve(before.journalDir));
  }
  const afterScan = await scanInternal(rootAbs, { excludeAbs });
  const changes = computeChanges(before.entries, afterScan.entries);
  const protectedTouched = countProtectedTouched(
    before.protectedEntries ?? before.skippedProtected ?? [],
    afterScan.protectedEntries,
  );
  return {
    changes,
    afterScan,
    scan: afterScan,
    entries: afterScan.entries,
    protectedEntries: afterScan.protectedEntries,
    skippedProtected: afterScan.protectedEntries,
    protectedTouched,
  };
}

/**
 * Finalize a journaled run: compute changes against the after-scan (or
 * accept a diffAfter() result), write `after.json`, return the JournalRun.
 * Accepts a ScanResult, a JournalDiff, or a plain scanned-entries /
 * changes array (the latter two carry no protected metadata, so
 * protectedTouched is 0 unless the array carries it as a property).
 */
export async function finalize(
  home: string,
  before: JournalBefore,
  afterScan: ScanResult | JournalDiff | JournalChange[] | ScanEntry[],
): Promise<JournalRun> {
  assertSafeRunId(before.runId);
  const homeAbs = path.resolve(home);
  const beforeProtected = before.protectedEntries ?? before.skippedProtected ?? [];
  let changes: JournalChange[];
  let protectedTouched = 0;
  if (Array.isArray(afterScan)) {
    const first = afterScan[0] as JournalChange | ScanEntry | undefined;
    const carried = afterScan as unknown as { protectedEntries?: ProtectedEntry[]; protectedTouched?: number };
    if (first !== undefined && "kind" in first) {
      changes = afterScan as JournalChange[];
      protectedTouched = typeof carried.protectedTouched === "number" ? carried.protectedTouched : 0;
    } else {
      const entries = afterScan as ScanEntry[];
      changes = computeChanges(before.entries, entries);
      protectedTouched = countProtectedTouched(beforeProtected, carried.protectedEntries ?? []);
    }
  } else if (
    afterScan !== null &&
    typeof afterScan === "object" &&
    Array.isArray((afterScan as JournalDiff).changes) &&
    (afterScan as JournalDiff).afterScan !== undefined
  ) {
    const diff = afterScan as JournalDiff;
    changes = diff.changes;
    protectedTouched = typeof diff.protectedTouched === "number"
      ? diff.protectedTouched
      : countProtectedTouched(beforeProtected, diff.afterScan.protectedEntries);
  } else if (
    afterScan !== null &&
    typeof afterScan === "object" &&
    Array.isArray((afterScan as ScanResult).entries)
  ) {
    const scan = afterScan as ScanResult;
    changes = computeChanges(before.entries, scan.entries);
    protectedTouched = countProtectedTouched(beforeProtected, scan.protectedEntries ?? []);
  } else {
    throw new JournalError("journal_invalid_data", "finalize requires an after-scan or diff result");
  }

  const run: JournalRun = {
    runId: before.runId,
    ts: nowIsoDefault(),
    changes,
    protectedTouched,
    projectRoot: before.projectRoot,
  };
  const runDir = journalDir(homeAbs, before.runId);
  try {
    await mkdir(runDir, { recursive: true });
  } catch (err) {
    throw wrapIo("create journal directory", err);
  }
  await writeJsonAtomic(path.join(runDir, "after.json"), {
    runId: run.runId,
    ts: run.ts,
    changes: run.changes,
    protectedTouched: run.protectedTouched,
  });
  return run;
}

/* ------------------------------- reading ------------------------------- */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function readJsonFile(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new JournalError("journal_not_found", `journal file not found: ${path.basename(file)}`);
    }
    throw wrapIo(`read ${path.basename(file)}`, err);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new JournalError(
      "journal_invalid_data",
      `${path.basename(file)} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function numOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseProtectedList(value: unknown): ProtectedEntry[] {
  if (!Array.isArray(value)) return [];
  const out: ProtectedEntry[] = [];
  for (const item of value) {
    if (typeof item === "string" && item !== "") {
      out.push({ path: item, relPath: item, size: 0, mtimeMs: 0 });
      continue;
    }
    const rec = asRecord(item);
    if (rec !== null && typeof rec["path"] === "string" && rec["path"] !== "") {
      const p = rec["path"] as string;
      out.push({
        path: p,
        relPath: typeof rec["relPath"] === "string" ? (rec["relPath"] as string) : p,
        size: numOrUndefined(rec["size"]) ?? 0,
        mtimeMs: numOrUndefined(rec["mtimeMs"]) ?? 0,
      });
    }
  }
  return out;
}

function parseBefore(raw: unknown, runId: string): JournalBefore {
  const rec = asRecord(raw);
  if (rec === null || !Array.isArray(rec["entries"])) {
    throw new JournalError("journal_invalid_data", "before.json is malformed (missing entries)");
  }
  const entries: JournalBeforeEntry[] = [];
  for (const item of rec["entries"]) {
    const e = asRecord(item);
    const p = typeof e?.["path"] === "string"
      ? (e["path"] as string)
      : typeof e?.["relPath"] === "string"
        ? (e["relPath"] as string)
        : "";
    if (e === null || p === "" || typeof e["sha256"] !== "string") {
      throw new JournalError("journal_invalid_data", "before.json has a malformed entry");
    }
    entries.push({
      path: p,
      relPath: typeof e["relPath"] === "string" ? (e["relPath"] as string) : p,
      size: numOrUndefined(e["size"]) ?? 0,
      sha256: e["sha256"] as string,
      copied: e["copied"] === true,
      ...(typeof e["skipReason"] === "string" ? { skipReason: e["skipReason"] as string } : {}),
      ...(typeof e["skipped"] === "string" ? { skipped: e["skipped"] as string } : {}),
      ...(numOrUndefined(e["mode"]) !== undefined ? { mode: numOrUndefined(e["mode"]) as number } : {}),
    });
  }
  const skippedProtected = parseProtectedList(rec["skippedProtected"] ?? rec["protectedEntries"]);
  return {
    runId: typeof rec["runId"] === "string" ? (rec["runId"] as string) : runId,
    projectRoot: typeof rec["projectRoot"] === "string" ? (rec["projectRoot"] as string) : "",
    ts: typeof rec["ts"] === "string" ? (rec["ts"] as string) : "",
    entries,
    skippedProtected,
    protectedEntries: skippedProtected,
    skippedSymlinks: numOrUndefined(rec["skippedSymlinks"]) ?? 0,
    skippedUnsafe: numOrUndefined(rec["skippedUnsafe"]) ?? 0,
    skippedReadErrors: numOrUndefined(rec["skippedReadErrors"]) ?? 0,
    journalDir: "",
    journalRoot: "",
  };
}

function parseAfter(raw: unknown): JournalRun {
  const rec = asRecord(raw);
  if (rec === null || typeof rec["runId"] !== "string" || !Array.isArray(rec["changes"])) {
    throw new JournalError("journal_invalid_data", "after.json is malformed (missing runId/changes)");
  }
  const changes: JournalChange[] = [];
  for (const item of rec["changes"]) {
    const c = asRecord(item);
    const p = typeof c?.["path"] === "string"
      ? (c["path"] as string)
      : typeof c?.["relPath"] === "string"
        ? (c["relPath"] as string)
        : "";
    const kind = c?.["kind"];
    if (c === null || p === "" || (kind !== "added" && kind !== "modified" && kind !== "deleted")) {
      throw new JournalError("journal_invalid_data", "after.json has a malformed change");
    }
    changes.push({
      path: p,
      relPath: typeof c["relPath"] === "string" ? (c["relPath"] as string) : p,
      kind,
      ...(typeof c["beforeSha"] === "string" ? { beforeSha: c["beforeSha"] as string } : {}),
      ...(typeof c["afterSha"] === "string" ? { afterSha: c["afterSha"] as string } : {}),
      ...(numOrUndefined(c["beforeSize"]) !== undefined ? { beforeSize: numOrUndefined(c["beforeSize"]) as number } : {}),
      ...(numOrUndefined(c["afterSize"]) !== undefined ? { afterSize: numOrUndefined(c["afterSize"]) as number } : {}),
    });
  }
  return {
    runId: rec["runId"] as string,
    ts: typeof rec["ts"] === "string" ? (rec["ts"] as string) : "",
    changes,
    protectedTouched: numOrUndefined(rec["protectedTouched"]) ?? 0,
  };
}

/** Read one finalized journal run (after.json), or null when absent. */
export async function readJournalRun(home: string, runId: string): Promise<JournalRun | null> {
  assertSafeRunId(runId);
  const file = path.join(journalDir(home, runId), "after.json");
  try {
    return parseAfter(await readJsonFile(file));
  } catch (err) {
    if (err instanceof JournalError && err.code === "journal_not_found") return null;
    throw err;
  }
}

/** List finalized journal runs under `home`, newest first (by after.json ts). */
export async function listJournalRuns(home: string): Promise<JournalRunSummary[]> {
  const root = journalRoot(home);
  let dirents;
  try {
    dirents = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: JournalRunSummary[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
    const runId = dirent.name;
    if (!isSafeRunId(runId)) continue;
    let run: JournalRun;
    try {
      run = parseAfter(await readJsonFile(path.join(root, runId, "after.json")));
    } catch {
      continue; // incomplete/corrupt run: skip, never crash the list
    }
    const undone = await pathExists(path.join(root, runId, "undone.json"));
    out.push({
      runId,
      ts: run.ts,
      undone,
      changeCount: run.changes.length,
      protectedTouched: run.protectedTouched,
    });
  }
  out.sort((a, b) => {
    if (a.ts !== b.ts) return a.ts < b.ts ? 1 : -1;
    return a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0;
  });
  return out;
}

/* -------------------------------- undo --------------------------------- */

function safeResolveInside(rootAbs: string, relPosix: string): string | null {
  if (relPosix === "" || relPosix.includes("\0")) return null;
  if (path.posix.isAbsolute(relPosix) || /^[A-Za-z]:/.test(relPosix)) return null;
  const segments = relPosix.replaceAll("\\", "/").split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  const abs = path.resolve(rootAbs, ...segments);
  return isInsideDir(rootAbs, abs) && abs !== rootAbs ? abs : null;
}

type CurrentState =
  | { kind: "missing" }
  | { kind: "file"; sha256: string }
  | { kind: "symlink" }
  | { kind: "other" };

async function currentFileState(abs: string): Promise<CurrentState> {
  let entryStat: Stats;
  try {
    entryStat = await lstat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "other" };
  }
  if (entryStat.isSymbolicLink()) return { kind: "symlink" };
  if (!entryStat.isFile()) return { kind: "other" };
  try {
    const hashed = await hashFileStreaming(abs);
    return { kind: "file", sha256: hashed.sha256 };
  } catch {
    return { kind: "other" };
  }
}

async function restoreBlob(
  blobAbs: string,
  destAbs: string,
  expectedSha: string,
  mode: number | undefined,
): Promise<boolean> {
  const parent = path.dirname(destAbs);
  await mkdir(parent, { recursive: true });
  const tmp = path.join(parent, `.journal-tmp-${randomUUID()}`);
  try {
    await copyFile(blobAbs, tmp);
    const hashed = await hashFileStreaming(tmp);
    if (hashed.sha256 !== expectedSha) {
      await rm(tmp, { force: true }).catch(() => undefined);
      return false;
    }
    if (mode !== undefined) {
      await chmod(tmp, mode & 0o777).catch(() => undefined);
    }
    try {
      await rename(tmp, destAbs);
    } catch {
      // Windows rename over an existing file can fail; the caller already
      // hash-verified the destination, so unlink+rename is safe here.
      await unlink(destAbs).catch(() => undefined);
      await rename(tmp, destAbs);
    }
    return true;
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw wrapIo(`restore ${path.basename(destAbs)} from journal blob`, err);
  }
}

/**
 * Undo one journaled run: added files are deleted, modified/deleted files
 * are restored from blobs — each only when the current content still
 * matches the run's after-hash (person edits after the run conflict and
 * are left untouched). Writes `undone.json`; a second call returns
 * `{ alreadyUndone: true, ... }` without touching any file.
 */
export async function undo(
  home: string,
  runId: string,
  projectRoot: string,
): Promise<JournalUndoResult> {
  assertSafeRunId(runId);
  const homeAbs = path.resolve(home);
  const rootAbs = path.resolve(projectRoot);
  const runDir = journalDir(homeAbs, runId);

  if (await pathExists(path.join(runDir, "undone.json"))) {
    return { runId, restored: [], deleted: [], conflicts: [], unrestorable: [], alreadyUndone: true };
  }

  const before = parseBefore(await readJsonFile(path.join(runDir, "before.json")), runId);
  before.journalDir = runDir;
  before.journalRoot = journalRoot(homeAbs);
  const after = parseAfter(await readJsonFile(path.join(runDir, "after.json")));

  const beforeByPath = new Map(before.entries.map((e) => [e.path, e]));
  const result: JournalUndoResult = {
    runId,
    restored: [],
    deleted: [],
    conflicts: [],
    unrestorable: [],
  };

  const changes = [...after.changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const change of changes) {
    const rel = change.path;
    const abs = safeResolveInside(rootAbs, rel);
    if (abs === null) {
      result.conflicts.push({ path: rel, reason: "unsafe path outside the project root; not touched" });
      continue;
    }
    if (isProtectedPath(rel)) {
      result.conflicts.push({ path: rel, reason: "protected path; the journal never touches it" });
      continue;
    }
    if (isSkippedDirPath(rel)) {
      result.conflicts.push({ path: rel, reason: "path under a skipped directory; not touched" });
      continue;
    }
    const current = await currentFileState(abs);

    if (change.kind === "added") {
      if (current.kind !== "file") {
        result.conflicts.push({
          path: rel,
          reason: current.kind === "missing"
            ? "file added by the run is already gone"
            : current.kind === "symlink"
              ? "path is now a symlink; not followed or deleted"
              : "path is no longer a regular file",
        });
        continue;
      }
      if (change.afterSha === undefined) {
        result.conflicts.push({ path: rel, reason: "journal record has no after-hash; refusing to delete" });
        continue;
      }
      if (current.sha256 !== change.afterSha) {
        result.conflicts.push({ path: rel, reason: "content changed since the run; left untouched" });
        continue;
      }
      try {
        await unlink(abs);
        result.deleted.push(rel);
      } catch (err) {
        result.conflicts.push({ path: rel, reason: `could not delete: ${err instanceof Error ? err.message : String(err)}` });
      }
      continue;
    }

    const beforeEntry = beforeByPath.get(rel);
    const unrestorableHere = (): void => {
      result.unrestorable.push(rel);
    };

    if (change.kind === "modified") {
      if (beforeEntry === undefined || !beforeEntry.copied || beforeEntry.skipReason === "too_large" || beforeEntry.skipped === "too_large") {
        unrestorableHere();
        continue;
      }
      if (current.kind !== "file") {
        result.conflicts.push({
          path: rel,
          reason: current.kind === "missing"
            ? "file modified by the run is now missing"
            : current.kind === "symlink"
              ? "path is now a symlink; not followed"
              : "path is no longer a regular file",
        });
        continue;
      }
      if (change.afterSha === undefined) {
        result.conflicts.push({ path: rel, reason: "journal record has no after-hash; refusing to overwrite" });
        continue;
      }
      if (current.sha256 !== change.afterSha) {
        result.conflicts.push({ path: rel, reason: "content changed since the run; left untouched" });
        continue;
      }
      const blob = blobPath(homeAbs, runId, beforeEntry.sha256);
      if (!(await pathExists(blob))) {
        unrestorableHere();
        continue;
      }
      const ok = await restoreBlob(blob, abs, beforeEntry.sha256, beforeEntry.mode);
      if (ok) result.restored.push(rel);
      else result.conflicts.push({ path: rel, reason: "journal blob failed its hash check; not restored" });
      continue;
    }

    // deleted
    if (current.kind === "file") {
      if (beforeEntry !== undefined && current.sha256 === beforeEntry.sha256) {
        result.restored.push(rel); // already back with the original content
      } else {
        result.conflicts.push({ path: rel, reason: "path was recreated after the run; refusing to overwrite it" });
      }
      continue;
    }
    if (current.kind !== "missing") {
      result.conflicts.push({
        path: rel,
        reason: current.kind === "symlink" ? "path is now a symlink; not followed" : "path exists and is not a regular file",
      });
      continue;
    }
    if (beforeEntry === undefined || !beforeEntry.copied || beforeEntry.skipReason === "too_large" || beforeEntry.skipped === "too_large") {
      unrestorableHere();
      continue;
    }
    const blob = blobPath(homeAbs, runId, beforeEntry.sha256);
    if (!(await pathExists(blob))) {
      unrestorableHere();
      continue;
    }
    const ok = await restoreBlob(blob, abs, beforeEntry.sha256, beforeEntry.mode);
    if (ok) result.restored.push(rel);
    else result.conflicts.push({ path: rel, reason: "journal blob failed its hash check; not restored" });
  }

  await writeJsonAtomic(path.join(runDir, "undone.json"), {
    ts: nowIsoDefault(),
    result,
  });
  return result;
}
