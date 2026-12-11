/**
 * File Journal v1 tests: capture/diff/finalize/undo over a tmp project,
 * protected-path handling (content never read or copied), symlink
 * skipping, too-large files, and budget aborts.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  JournalError,
  MAX_FILE_BYTES,
  PROTECTED_PATTERNS,
  SKIP_DIRS,
  captureBefore,
  diffAfter,
  finalize,
  isProtectedPath,
  listJournalRuns,
  scanProject,
  undo,
} from "../src/journal.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

function write(root: string, rel: string, content: string | Buffer): string {
  const abs = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

function read(root: string, rel: string): string {
  return readFileSync(path.join(root, ...rel.split("/")), "utf8");
}

function sha256Of(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function allFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...allFilesRecursive(abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

describe("journal constants + protected matching", () => {
  it("exports the budget/skip/protected constants from the brief", () => {
    expect(MAX_FILE_BYTES).toBe(10 * 1024 * 1024);
    expect(SKIP_DIRS).toContain(".git");
    expect(SKIP_DIRS).toContain("node_modules");
    expect(SKIP_DIRS).toContain(".agentstore");
    for (const pattern of [".env", ".env.*", "*.pem", "*.key", "id_rsa*", "id_ed25519*", ".ssh/**", "*credentials*", ".aws/**", "*.p12", "*.pfx"]) {
      expect(PROTECTED_PATTERNS).toContain(pattern);
    }
  });

  it("matches protected paths by basename or segment, at any depth", () => {
    expect(isProtectedPath(".env")).toBe(true);
    expect(isProtectedPath(".env.local")).toBe(true);
    expect(isProtectedPath("sub/.env.production")).toBe(true);
    expect(isProtectedPath("sub/id_rsa_root")).toBe(true);
    expect(isProtectedPath(".ssh/id_ed25519")).toBe(true);
    expect(isProtectedPath("config/credentials.json")).toBe(true);
    expect(isProtectedPath("certs/server.pem")).toBe(true);
    expect(isProtectedPath("a/b/key.key")).toBe(true);
    expect(isProtectedPath(".aws/config")).toBe(true);
    expect(isProtectedPath("src/index.ts")).toBe(false);
    expect(isProtectedPath("docs/environment.md")).toBe(false);
  });
});

describe("scanProject", () => {
  it("returns sorted entries, records protected metadata, skips SKIP_DIRS and symlinks", async () => {
    const root = makeTmp("journal-scan-");
    write(root, "b.txt", "b");
    write(root, "a.txt", "a");
    write(root, "sub/c.txt", "c");
    write(root, ".env", "SECRET=scan-marker");
    write(root, "node_modules/pkg/index.js", "ignored");
    write(root, ".git/config", "ignored");

    let symlinkCreated = false;
    try {
      symlinkSync(path.join(root, "a.txt"), path.join(root, "link.txt"), "file");
      symlinkCreated = true;
    } catch {
      try {
        symlinkSync(path.join(root, "sub"), path.join(root, "linkdir"), "junction");
        symlinkCreated = true;
      } catch {
        symlinkCreated = false; // Windows without symlink privilege: noted, not faked
      }
    }

    const scan = await scanProject(root);
    expect(scan.entries.map((e) => e.relPath)).toEqual(["a.txt", "b.txt", "sub/c.txt"]);
    expect(scan.entries.map((e) => e.path)).toEqual(["a.txt", "b.txt", "sub/c.txt"]);
    expect(scan.entries[0]?.sha256).toBe(sha256Of("a"));
    expect(scan.skippedProtected.map((e) => e.path)).toEqual([".env"]);
    expect(scan.protectedEntries[0]?.size).toBeGreaterThan(0);
    if (symlinkCreated) {
      expect(scan.skippedSymlinks).toBeGreaterThanOrEqual(1);
      expect(scan.entries.map((e) => e.relPath)).not.toContain("link.txt");
      expect(scan.entries.map((e) => e.relPath)).not.toContain("linkdir/c.txt");
    }
  });
});

describe("capture + diff + finalize", () => {
  it("reports exact change kinds, counts the .env touch, and never copies protected content", async () => {
    const root = makeTmp("journal-proj-");
    const home = makeTmp("journal-home-");
    write(root, "a.txt", "alpha\n");
    write(root, "existing.txt", "before\n");
    write(root, "remove-me.txt", "bye\n");
    write(root, "sub/keep.txt", "keep\n");
    const envMarker = "journal-secret-marker-12345";
    write(root, ".env", `SECRET=${envMarker}\n`);
    write(root, "sub/id_rsa_root", "private-key-marker-67890\n");

    const before = await captureBefore(home, root, "run-1");
    expect(before.entries.map((e) => e.path).sort()).toEqual([
      "a.txt",
      "existing.txt",
      "remove-me.txt",
      "sub/keep.txt",
    ]);
    expect(before.skippedProtected.map((e) => e.path).sort()).toEqual([".env", "sub/id_rsa_root"]);
    expect(before.entries.every((e) => e.copied)).toBe(true);

    // The .env blob must not exist, and its bytes must appear nowhere
    // under the journal dir (blobs or JSON manifests).
    const envSha = sha256Of(`SECRET=${envMarker}\n`);
    expect(existsSync(path.join(home, "journal", "run-1", "blobs", envSha))).toBe(false);
    for (const file of allFilesRecursive(path.join(home, "journal"))) {
      const bytes = readFileSync(file);
      expect(bytes.includes(Buffer.from(envMarker))).toBe(false);
      expect(bytes.includes(Buffer.from("private-key-marker-67890"))).toBe(false);
    }

    // Mutations: modify, delete, add, and touch the protected .env.
    write(root, "existing.txt", "before\nafter\n");
    rmSync(path.join(root, "remove-me.txt"));
    write(root, "changed.txt", "changed\n");
    write(root, ".env", `SECRET=${envMarker}-rotated-longer\n`);

    const diff = await diffAfter(before, root);
    expect(diff.changes.map((c) => `${c.kind} ${c.path}`)).toEqual([
      "added changed.txt",
      "modified existing.txt",
      "deleted remove-me.txt",
    ]);
    const modified = diff.changes.find((c) => c.path === "existing.txt");
    expect(modified?.beforeSize).toBe("before\n".length);
    expect(modified?.afterSize).toBe("before\nafter\n".length);
    expect(diff.protectedTouched).toBe(1);

    const run = await finalize(home, before, diff);
    expect(run.runId).toBe("run-1");
    expect(run.changes).toHaveLength(3);
    expect(run.protectedTouched).toBe(1);

    const afterJson = JSON.parse(
      readFileSync(path.join(home, "journal", "run-1", "after.json"), "utf8"),
    ) as { changes: unknown[]; protectedTouched: number };
    expect(afterJson.changes).toHaveLength(3);
    expect(afterJson.protectedTouched).toBe(1);

    const runs = await listJournalRuns(home);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ runId: "run-1", undone: false, changeCount: 3 });
  });

  it("finalize also accepts a plain after-scan", async () => {
    const root = makeTmp("journal-proj2-");
    const home = makeTmp("journal-home2-");
    write(root, "a.txt", "one");
    const before = await captureBefore(home, root, "run-scan");
    write(root, "a.txt", "one-two");
    const afterScan = await scanProject(root);
    const run = await finalize(home, before, afterScan);
    expect(run.changes.map((c) => `${c.kind} ${c.path}`)).toEqual(["modified a.txt"]);
  });
});

describe("undo", () => {
  it("restores byte-identical content, deletes added files, and refuses post-run edits as conflicts", async () => {
    const root = makeTmp("journal-undo-proj-");
    const home = makeTmp("journal-undo-home-");
    write(root, "a.txt", "alpha\n");
    write(root, "existing.txt", "orig-existing\n");
    write(root, "second.txt", "second-orig\n");
    write(root, "remove-me.txt", "bye\n");

    const before = await captureBefore(home, root, "run-undo");
    // Agent run: modify two files, delete one, add one.
    write(root, "existing.txt", "orig-existing\nagent-edit\n");
    write(root, "second.txt", "second-orig\nagent-edit\n");
    rmSync(path.join(root, "remove-me.txt"));
    write(root, "changed.txt", "changed\n");
    const run = await finalize(home, before, await diffAfter(before, root));
    expect(run.changes).toHaveLength(4);

    // The person edits existing.txt AFTER the run: undo must refuse it.
    write(root, "existing.txt", "person-edit-after-run\n");

    const result = await undo(home, "run-undo", root);
    expect(result.alreadyUndone).toBeUndefined();
    expect(result.restored.sort()).toEqual(["remove-me.txt", "second.txt"]);
    expect(result.deleted).toEqual(["changed.txt"]);
    expect(result.conflicts.map((c) => c.path)).toEqual(["existing.txt"]);
    expect(read(root, "second.txt")).toBe("second-orig\n");
    expect(read(root, "remove-me.txt")).toBe("bye\n");
    expect(existsSync(path.join(root, "changed.txt"))).toBe(false);
    expect(read(root, "existing.txt")).toBe("person-edit-after-run\n");
    expect(read(root, "a.txt")).toBe("alpha\n");

    // Second undo: honest no-op, files untouched.
    const again = await undo(home, "run-undo", root);
    expect(again.alreadyUndone).toBe(true);
    expect(again.restored).toEqual([]);
    expect(read(root, "existing.txt")).toBe("person-edit-after-run\n");
    expect(read(root, "second.txt")).toBe("second-orig\n");

    const runs = await listJournalRuns(home);
    expect(runs[0]?.undone).toBe(true);
  });

  it("undo of a missing run throws a typed JournalError", async () => {
    const root = makeTmp("journal-undo-missing-");
    const home = makeTmp("journal-undo-missing-home-");
    await expect(undo(home, "no-such-run", root)).rejects.toMatchObject({
      code: "journal_not_found",
    });
    await expect(undo(home, "no-such-run", root)).rejects.toBeInstanceOf(JournalError);
  });
});

describe("budgets + too-large files", () => {
  it("aborts capture with journal_budget_exceeded and writes no partial journal", async () => {
    const root = makeTmp("journal-budget-");
    const home = makeTmp("journal-budget-home-");
    write(root, "a.txt", "a");
    write(root, "b.txt", "b");
    write(root, "c.txt", "c");

    await expect(captureBefore(home, root, "run-budget", { maxFiles: 2 })).rejects.toMatchObject({
      code: "journal_budget_exceeded",
    });
    expect(existsSync(path.join(home, "journal", "run-budget"))).toBe(false);

    await expect(
      captureBefore(home, root, "run-budget-bytes", { maxTotalBytes: 2 }),
    ).rejects.toMatchObject({ code: "journal_budget_exceeded" });
    expect(existsSync(path.join(home, "journal", "run-budget-bytes"))).toBe(false);
  });

  it("records too-large files without copying them; diff still reports them and undo lists them unrestorable", async () => {
    const root = makeTmp("journal-big-");
    const home = makeTmp("journal-big-home-");
    write(root, "small.txt", "small-before\n");
    const bigAbs = write(root, "big.bin", "");
    truncateSync(bigAbs, MAX_FILE_BYTES + 1); // sparse: fast, hashes as zeros

    const before = await captureBefore(home, root, "run-big");
    const bigEntry = before.entries.find((e) => e.path === "big.bin");
    expect(bigEntry?.copied).toBe(false);
    expect(bigEntry?.skipReason).toBe("too_large");
    expect(bigEntry?.skipped).toBe("too_large");
    expect(bigEntry?.size).toBe(MAX_FILE_BYTES + 1);
    expect(existsSync(path.join(home, "journal", "run-big", "blobs", bigEntry?.sha256 ?? ""))).toBe(false);

    write(root, "small.txt", "small-after\n");
    truncateSync(bigAbs, MAX_FILE_BYTES + 2);

    const diff = await diffAfter(before, root);
    expect(diff.changes.map((c) => `${c.kind} ${c.path}`)).toEqual([
      "modified big.bin",
      "modified small.txt",
    ]);
    await finalize(home, before, diff);

    const result = await undo(home, "run-big", root);
    expect(result.unrestorable).toEqual(["big.bin"]);
    expect(result.restored).toEqual(["small.txt"]);
    expect(read(root, "small.txt")).toBe("small-before\n");
    // big.bin is left exactly as the run left it (its content was never copied).
    const { statSync } = await import("node:fs");
    expect(statSync(bigAbs).size).toBe(MAX_FILE_BYTES + 2);
  });
});
