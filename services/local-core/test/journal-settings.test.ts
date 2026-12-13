/**
 * Journal diff lines + settings persistence tests: real HTTP servers on
 * ephemeral loopback ports (harness mirrored from local-core.test.ts,
 * whose helpers are not exported), temp data/journal trees under the OS
 * temp dir. No network beyond 127.0.0.1, no sleeps, per-test cores.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { afterAll, describe, expect, it } from "vitest";

import type { LocalCoreConfig } from "../src/config.js";
import { createLocalCoreServer } from "../src/server.js";
import { loadCoreToken, LocalConfigStore } from "../src/store.js";

/* ------------------------------ test harness ------------------------------ */

const cleanups: Array<() => Promise<void>> = [];
const coreTokensByPort = new Map<number, string>();

function trackCleanup(fn: () => Promise<void>): void {
  cleanups.push(fn);
}

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
});

async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface CoreHandle {
  rootDir: string;
  dataDir: string;
  agentstoreHome: string;
  sessionsDir: string;
  config: LocalCoreConfig;
  store: LocalConfigStore;
  port: number;
  coreToken: string;
}

async function startCore(): Promise<CoreHandle> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "as-journal-settings-"));
  const dataDir = path.join(rootDir, "data");
  const agentsDir = path.join(rootDir, "agents");
  await mkdir(agentsDir, { recursive: true });
  const agentstoreHome = path.join(rootDir, "agentstore-home");
  const sessionsDir = path.join(agentstoreHome, "sessions");
  const config: LocalCoreConfig = {
    port: 0,
    cloudBaseUrl: `http://127.0.0.1:${await closedPort()}`,
    dataDir,
    agentsDirs: [agentsDir],
    sessionsDir,
  };
  const store = new LocalConfigStore(dataDir);
  await store.load();
  const server = createLocalCoreServer(config, store);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const coreToken = loadCoreToken(dataDir);
  coreTokensByPort.set(port, coreToken);
  trackCleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true });
  });
  return { rootDir, dataDir, agentstoreHome, sessionsDir, config, store, port, coreToken };
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: unknown;
}

function rawRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
    /** null = send no core token; string = send it verbatim; undefined = the port's token. */
    coreToken?: string | null;
  },
): Promise<RawResponse> {
  const headers: Record<string, string> = {};
  const tokenForPort =
    options.coreToken === undefined ? coreTokensByPort.get(port) : options.coreToken;
  if (tokenForPort) headers["x-agentstore-core-token"] = tokenForPort;
  Object.assign(headers, options.headers ?? {});
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function jsonRecord(value: unknown): Record<string, unknown> {
  expect(value).not.toBeNull();
  expect(typeof value).toBe("object");
  expect(Array.isArray(value)).toBe(false);
  return value as Record<string, unknown>;
}

function errorCode(value: unknown): unknown {
  return jsonRecord(value)["code"];
}

function changesOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  expect(Array.isArray(body["changes"])).toBe(true);
  return body["changes"] as Array<Record<string, unknown>>;
}

const MUTATION_HEADERS = { "x-agentstore-core": "1", "content-type": "application/json" };

/* ------------------------------ journal fixtures ------------------------------ */

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const RUN_ID_2 = "22222222-3333-4444-8555-666666666666";

async function writeJournal(
  core: CoreHandle,
  runId: string,
  changes: unknown[],
  snapshots: { before?: Record<string, string | Buffer>; after?: Record<string, string | Buffer> } = {},
): Promise<string> {
  const runDir = path.join(path.dirname(core.sessionsDir), "journal", runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(
    path.join(runDir, "after.json"),
    JSON.stringify({
      runId,
      ts: "2026-12-12T00:00:00.000Z",
      changes,
      protectedTouched: 2,
    }),
    "utf8",
  );
  for (const side of ["before", "after"] as const) {
    for (const [rel, content] of Object.entries(snapshots[side] ?? {})) {
      const full = path.join(runDir, side, ...rel.split("/"));
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
    }
  }
  return runDir;
}

function sha256Of(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Real CLI journal layout fixture: after.json (via writeJournal),
 * before.json with `entries[].sha256`, and content-addressed
 * `blobs/<sha256>` files. No before/<path> snapshot dirs.
 */
async function writeBlobJournal(
  core: CoreHandle,
  runId: string,
  options: {
    changes: unknown[];
    beforeEntries?: Array<{ path: string; sha256: string }>;
    afterEntries?: Array<{ path: string; sha256: string }>;
    blobs?: Record<string, string | Buffer>;
  },
): Promise<string> {
  const runDir = await writeJournal(core, runId, options.changes);
  if (options.beforeEntries !== undefined) {
    await writeFile(
      path.join(runDir, "before.json"),
      JSON.stringify({
        runId,
        ts: "2026-12-12T00:00:00.000Z",
        entries: options.beforeEntries.map((e) => ({
          path: e.path,
          relPath: e.path,
          size: 0,
          sha256: e.sha256,
          copied: true,
        })),
      }),
      "utf8",
    );
  }
  if (options.afterEntries !== undefined) {
    await writeFile(
      path.join(runDir, "after.json"),
      JSON.stringify({
        runId,
        ts: "2026-12-12T00:00:00.000Z",
        changes: options.changes,
        protectedTouched: 0,
        entries: options.afterEntries.map((e) => ({
          path: e.path,
          relPath: e.path,
          size: 0,
          sha256: e.sha256,
        })),
      }),
      "utf8",
    );
  }
  for (const [sha, content] of Object.entries(options.blobs ?? {})) {
    const full = path.join(runDir, "blobs", sha);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return runDir;
}

describe("GET /v1/journal/:runId diff lines", () => {
  it("adds lines from before/after snapshots; absent snapshots keep the change untouched", async () => {
    const core = await startCore();
    await writeJournal(
      core,
      RUN_ID,
      [
        { path: "a.txt", kind: "modified", beforeSize: 14, afterSize: 14 },
        { path: "sub/new.txt", kind: "added", afterSize: 12 },
        { path: "gone.txt", kind: "deleted", beforeSize: 4 },
        { path: "missing.txt", kind: "modified", beforeSize: 3, afterSize: 5 },
      ],
      {
        before: {
          "a.txt": "one\ntwo\nthree\n",
          "gone.txt": "bye\n",
        },
        after: {
          "a.txt": "one\nTWO\nthree\n",
          "sub/new.txt": "hello\nworld\n",
        },
      },
    );

    const res = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID}` });
    expect(res.status).toBe(200);
    const body = jsonRecord(res.json);
    expect(body["runId"]).toBe(RUN_ID);
    expect(body["ts"]).toBe("2026-12-12T00:00:00.000Z");
    expect(body["protectedTouched"]).toBe(2);
    expect(res.text).not.toContain(core.coreToken);

    const changes = changesOf(body);
    expect(changes).toHaveLength(4);
    expect(changes[0]).toEqual({
      path: "a.txt",
      kind: "modified",
      beforeSize: 14,
      afterSize: 14,
      lines: [
        { type: "ctx", text: "one" },
        { type: "del", text: "two" },
        { type: "add", text: "TWO" },
        { type: "ctx", text: "three" },
      ],
      addedLines: 1,
      removedLines: 1,
    });
    expect(changes[1]?.["lines"]).toEqual([
      { type: "add", text: "hello" },
      { type: "add", text: "world" },
    ]);
    expect(changes[1]?.["addedLines"]).toBe(2);
    expect(changes[1]?.["removedLines"]).toBe(0);
    expect(changes[1]).not.toHaveProperty("truncated");
    expect(changes[2]?.["lines"]).toEqual([{ type: "del", text: "bye" }]);
    expect(changes[2]?.["addedLines"]).toBe(0);
    expect(changes[2]?.["removedLines"]).toBe(1);
    // No snapshots on disk: lines honestly omitted, fields unchanged.
    expect(changes[3]).toEqual({ path: "missing.txt", kind: "modified", beforeSize: 3, afterSize: 5 });
    expect(changes[3]).not.toHaveProperty("lines");
    expect(changes[3]).not.toHaveProperty("addedLines");
    expect(changes[3]).not.toHaveProperty("removedLines");
  });

  it("caps diff lines at 200 per file and flags truncated:true", async () => {
    const core = await startCore();
    const beforeText = `${Array.from({ length: 250 }, (_, i) => `line${i}`).join("\n")}\n`;
    const afterLines = Array.from({ length: 250 }, (_, i) => `line${i}`);
    afterLines[249] = "changed-last";
    await writeJournal(
      core,
      RUN_ID,
      [{ path: "big.txt", kind: "modified" }],
      { before: { "big.txt": beforeText }, after: { "big.txt": `${afterLines.join("\n")}\n` } },
    );

    const res = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID}` });
    expect(res.status).toBe(200);
    const changes = changesOf(jsonRecord(res.json));
    const lines = changes[0]?.["lines"] as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(200);
    expect(lines[0]).toEqual({ type: "ctx", text: "line0" });
    expect(lines[199]).toEqual({ type: "ctx", text: "line199" });
    expect(changes[0]?.["truncated"]).toBe(true);
    // Full-diff counts are real even when display lines are capped.
    expect(changes[0]?.["addedLines"]).toBe(1);
    expect(changes[0]?.["removedLines"]).toBe(1);
  });

  it("runId traversal is 404 and a traversing change path leaks nothing", async () => {
    const core = await startCore();
    const sentinel = "SENTINEL-OUTSIDE-SNAPSHOT";
    const runDir = await writeJournal(
      core,
      RUN_ID,
      [{ path: "../secret.txt", kind: "modified", beforeSize: 1, afterSize: 1 }],
    );
    // Lives at <runDir>/secret.txt: before/../secret.txt if the guard failed.
    await writeFile(path.join(runDir, "secret.txt"), sentinel, "utf8");

    const traversal = await rawRequest(core.port, {
      path: "/v1/journal/%2e%2e%2fsecret",
    });
    expect(traversal.status).toBe(404);
    expect(errorCode(traversal.json)).toBe("journal_not_found");

    const res = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID}` });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(sentinel);
    const changes = changesOf(jsonRecord(res.json));
    expect(changes[0]).toEqual({ path: "../secret.txt", kind: "modified", beforeSize: 1, afterSize: 1 });
    expect(changes[0]).not.toHaveProperty("lines");
    expect(changes[0]).not.toHaveProperty("addedLines");
    expect(changes[0]).not.toHaveProperty("removedLines");
  });

  it("oversize and binary snapshots are skipped (no lines)", async () => {
    const core = await startCore();
    await writeJournal(
      core,
      RUN_ID_2,
      [
        { path: "huge.txt", kind: "modified" },
        { path: "blob.bin", kind: "modified" },
      ],
      {
        before: { "huge.txt": "a\n", "blob.bin": "text\n" },
        after: {
          "huge.txt": "x".repeat(256 * 1024 + 1),
          "blob.bin": Buffer.from([0x61, 0x00, 0x62, 0x0a]),
        },
      },
    );

    const res = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID_2}` });
    expect(res.status).toBe(200);
    const changes = changesOf(jsonRecord(res.json));
    expect(changes).toHaveLength(2);
    for (const change of changes) {
      expect(change).not.toHaveProperty("lines");
      expect(change).not.toHaveProperty("truncated");
      expect(change).not.toHaveProperty("addedLines");
      expect(change).not.toHaveProperty("removedLines");
    }
    expect(res.text).not.toContain("x".repeat(1024));
  });

  it("journal route sits under the core-token guard like sessions", async () => {
    const core = await startCore();
    await writeJournal(core, RUN_ID, [{ path: "a.txt", kind: "modified" }]);

    const missing = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID}`, coreToken: null });
    expect(missing.status).toBe(401);
    expect(errorCode(missing.json)).toBe("core_token_required");

    const wrong = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID}`, coreToken: "0".repeat(64) });
    expect(wrong.status).toBe(403);
    expect(errorCode(wrong.json)).toBe("core_token_invalid");
  });

  it("resolves modified/added/deleted diff lines from blobs when snapshot dirs are absent", async () => {
    const core = await startCore();
    const beforeText = "alpha\nbeta\ngamma\n";
    const afterText = "alpha\nBETA\ngamma\ndelta\n";
    const beforeSha = sha256Of(beforeText);
    const afterSha = sha256Of(afterText);
    const addedText = "fresh\nfile\n";
    const addedSha = sha256Of(addedText);
    const deletedText = "old\nonly\n";
    const deletedSha = sha256Of(deletedText);
    await writeBlobJournal(core, RUN_ID, {
      changes: [
        {
          path: "doc.txt",
          relPath: "doc.txt",
          kind: "modified",
          beforeSha,
          afterSha,
          beforeSize: Buffer.byteLength(beforeText),
          afterSize: Buffer.byteLength(afterText),
        },
        {
          path: "new.txt",
          relPath: "new.txt",
          kind: "added",
          afterSha: addedSha,
          afterSize: Buffer.byteLength(addedText),
        },
        {
          path: "old.txt",
          relPath: "old.txt",
          kind: "deleted",
          beforeSha: deletedSha,
          beforeSize: Buffer.byteLength(deletedText),
        },
      ],
      beforeEntries: [
        { path: "doc.txt", sha256: beforeSha },
        { path: "old.txt", sha256: deletedSha },
      ],
      blobs: {
        [beforeSha]: beforeText,
        [afterSha]: afterText,
        [addedSha]: addedText,
        [deletedSha]: deletedText,
      },
    });

    const res = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID}` });
    expect(res.status).toBe(200);
    const changes = changesOf(jsonRecord(res.json));
    expect(changes).toHaveLength(3);
    expect(changes[0]).toEqual({
      path: "doc.txt",
      relPath: "doc.txt",
      kind: "modified",
      beforeSha,
      afterSha,
      beforeSize: Buffer.byteLength(beforeText),
      afterSize: Buffer.byteLength(afterText),
      lines: [
        { type: "ctx", text: "alpha" },
        { type: "del", text: "beta" },
        { type: "del", text: "gamma" },
        { type: "add", text: "BETA" },
        { type: "add", text: "gamma" },
        { type: "add", text: "delta" },
      ],
      addedLines: 3,
      removedLines: 2,
    });
    expect(changes[1]).toEqual({
      path: "new.txt",
      relPath: "new.txt",
      kind: "added",
      afterSha: addedSha,
      afterSize: Buffer.byteLength(addedText),
      lines: [
        { type: "add", text: "fresh" },
        { type: "add", text: "file" },
      ],
      addedLines: 2,
      removedLines: 0,
    });
    expect(changes[2]).toEqual({
      path: "old.txt",
      relPath: "old.txt",
      kind: "deleted",
      beforeSha: deletedSha,
      beforeSize: Buffer.byteLength(deletedText),
      lines: [
        { type: "del", text: "old" },
        { type: "del", text: "only" },
      ],
      addedLines: 0,
      removedLines: 2,
    });
    for (const change of changes) expect(change).not.toHaveProperty("truncated");
  });

  it("blob diff uses the before.json entry sha when the change omits beforeSha, and null sha means an empty side", async () => {
    const core = await startCore();
    const beforeText = "x\ny\n";
    const afterText = "x\nz\n";
    const beforeSha = sha256Of(beforeText);
    const afterSha = sha256Of(afterText);
    const createdText = "made\n";
    const createdSha = sha256Of(createdText);
    await writeBlobJournal(core, RUN_ID_2, {
      changes: [
        { path: "via-entry.txt", relPath: "via-entry.txt", kind: "modified", afterSha },
        {
          path: "null-before.txt",
          relPath: "null-before.txt",
          kind: "modified",
          beforeSha: null,
          afterSha: createdSha,
        },
      ],
      beforeEntries: [{ path: "via-entry.txt", sha256: beforeSha }],
      blobs: {
        [beforeSha]: beforeText,
        [afterSha]: afterText,
        [createdSha]: createdText,
      },
    });

    const res = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID_2}` });
    expect(res.status).toBe(200);
    const changes = changesOf(jsonRecord(res.json));
    expect(changes[0]?.["lines"]).toEqual([
      { type: "ctx", text: "x" },
      { type: "del", text: "y" },
      { type: "add", text: "z" },
    ]);
    expect(changes[0]?.["addedLines"]).toBe(1);
    expect(changes[0]?.["removedLines"]).toBe(1);
    expect(changes[1]?.["lines"]).toEqual([{ type: "add", text: "made" }]);
    expect(changes[1]?.["addedLines"]).toBe(1);
    expect(changes[1]?.["removedLines"]).toBe(0);
  });

  it("bad/traversal shas, missing blobs, half-present blobs, and binary blobs are omitted without leaking", async () => {
    const core = await startCore();
    const sentinel = "SENTINEL-BLOB-TRAVERSAL";
    const aSha = sha256Of("a\n");
    const vSha = sha256Of("v\n");
    const h1Sha = sha256Of("h1\n");
    const binarySha = sha256Of(Buffer.from([0x61, 0x00, 0x62, 0x0a]));
    const evilChange = {
      path: "evil.txt",
      relPath: "evil.txt",
      kind: "modified",
      beforeSha: "../secret.txt",
      afterSha: aSha,
    };
    const missingChange = {
      path: "missing-blob.txt",
      relPath: "missing-blob.txt",
      kind: "modified",
      beforeSha: sha256Of("m1\n"),
      afterSha: sha256Of("m2\n"),
    };
    const runDir = await writeBlobJournal(core, RUN_ID, {
      changes: [
        evilChange,
        {
          path: "upper.txt",
          relPath: "upper.txt",
          kind: "modified",
          beforeSha: sha256Of("u\n").toUpperCase(),
          afterSha: vSha,
        },
        missingChange,
        {
          path: "half-blob.txt",
          relPath: "half-blob.txt",
          kind: "modified",
          beforeSha: h1Sha,
          afterSha: sha256Of("h2\n"),
        },
        { path: "binary.bin", relPath: "binary.bin", kind: "deleted", beforeSha: binarySha },
      ],
      blobs: {
        [aSha]: "a\n",
        [vSha]: "v\n",
        [h1Sha]: "h1\n",
        [binarySha]: Buffer.from([0x61, 0x00, 0x62, 0x0a]),
      },
    });
    // blobs/../secret.txt if a traversal sha were ever followed.
    await writeFile(path.join(runDir, "secret.txt"), sentinel, "utf8");

    const res = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID}` });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(sentinel);
    const changes = changesOf(jsonRecord(res.json));
    expect(changes).toHaveLength(5);
    expect(changes[0]).toEqual(evilChange);
    expect(changes[2]).toEqual(missingChange);
    for (const change of changes) {
      expect(change).not.toHaveProperty("lines");
      expect(change).not.toHaveProperty("addedLines");
      expect(change).not.toHaveProperty("removedLines");
      expect(change).not.toHaveProperty("truncated");
    }
  });

  it("snapshot dirs and blobs with identical contents produce identical lines and counts", async () => {
    const core = await startCore();
    const beforeText = "one\ntwo\nthree\n";
    const afterText = "one\nTWO\nthree\n";
    const beforeSha = sha256Of(beforeText);
    const afterSha = sha256Of(afterText);
    const runDir = await writeBlobJournal(core, RUN_ID, {
      changes: [{ path: "both.txt", relPath: "both.txt", kind: "modified", beforeSha, afterSha }],
      beforeEntries: [{ path: "both.txt", sha256: beforeSha }],
      blobs: { [beforeSha]: beforeText, [afterSha]: afterText },
    });
    await mkdir(path.join(runDir, "before"), { recursive: true });
    await writeFile(path.join(runDir, "before", "both.txt"), beforeText, "utf8");
    await mkdir(path.join(runDir, "after"), { recursive: true });
    await writeFile(path.join(runDir, "after", "both.txt"), afterText, "utf8");

    const res = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID}` });
    expect(res.status).toBe(200);
    const changes = changesOf(jsonRecord(res.json));
    expect(changes[0]?.["lines"]).toEqual([
      { type: "ctx", text: "one" },
      { type: "del", text: "two" },
      { type: "add", text: "TWO" },
      { type: "ctx", text: "three" },
    ]);
    expect(changes[0]?.["addedLines"]).toBe(1);
    expect(changes[0]?.["removedLines"]).toBe(1);
  });
});

/* ------------------------------ settings ------------------------------ */

describe("/v1/settings persistence", () => {
  it("GET defaults to light when no valid settings file exists", async () => {
    const core = await startCore();
    const res = await rawRequest(core.port, { path: "/v1/settings" });
    expect(res.status).toBe(200);
    expect(jsonRecord(res.json)).toEqual({ theme: "light" });
    expect(res.text).not.toContain(core.coreToken);

    // Corrupt and invalid stored values also fall back to light.
    await mkdir(core.dataDir, { recursive: true });
    await writeFile(path.join(core.dataDir, "settings.json"), "{not json", "utf8");
    const corrupt = await rawRequest(core.port, { path: "/v1/settings" });
    expect(jsonRecord(corrupt.json)).toEqual({ theme: "light" });

    await writeFile(path.join(core.dataDir, "settings.json"), JSON.stringify({ theme: "blue" }), "utf8");
    const invalid = await rawRequest(core.port, { path: "/v1/settings" });
    expect(jsonRecord(invalid.json)).toEqual({ theme: "light" });
  });

  it("POST valid persists to <dataDir>/settings.json and GET reads it back", async () => {
    const core = await startCore();

    const post = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/settings",
      headers: MUTATION_HEADERS,
      body: JSON.stringify({ theme: "dark" }),
    });
    expect(post.status).toBe(200);
    expect(jsonRecord(post.json)).toEqual({ theme: "dark" });
    expect(post.text).not.toContain(core.coreToken);

    const onDisk = JSON.parse(
      await readFile(path.join(core.dataDir, "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(onDisk).toEqual({ theme: "dark" });

    const get = await rawRequest(core.port, { path: "/v1/settings" });
    expect(get.status).toBe(200);
    expect(jsonRecord(get.json)).toEqual({ theme: "dark" });

    // Renaming over an existing settings file works too.
    const postLight = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/settings",
      headers: MUTATION_HEADERS,
      body: JSON.stringify({ theme: "light" }),
    });
    expect(postLight.status).toBe(200);
    const getLight = await rawRequest(core.port, { path: "/v1/settings" });
    expect(jsonRecord(getLight.json)).toEqual({ theme: "light" });
  });

  it("POST invalid theme or shape is 400 validation_error and persists nothing", async () => {
    const core = await startCore();
    const cases: unknown[] = [
      { theme: "blue" },
      { theme: 42 },
      { theme: "" },
      {},
      { theme: "dark", extra: true },
      ["dark"],
      "dark",
      null,
    ];
    for (const payload of cases) {
      const res = await rawRequest(core.port, {
        method: "POST",
        path: "/v1/settings",
        headers: MUTATION_HEADERS,
        body: JSON.stringify(payload),
      });
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(errorCode(res.json)).toBe("validation_error");
    }
    const malformed = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/settings",
      headers: MUTATION_HEADERS,
      body: "{not-json",
    });
    expect(malformed.status).toBe(400);
    expect(errorCode(malformed.json)).toBe("validation_error");

    const get = await rawRequest(core.port, { path: "/v1/settings" });
    expect(jsonRecord(get.json)).toEqual({ theme: "light" });
  });

  it("settings mutations keep the guard: no core header 403, no token 401", async () => {
    const core = await startCore();

    const noCoreHeader = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/settings",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "dark" }),
    });
    expect(noCoreHeader.status).toBe(403);
    expect(errorCode(noCoreHeader.json)).toBe("core_header_required");

    const noToken = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/settings",
      headers: MUTATION_HEADERS,
      coreToken: null,
      body: JSON.stringify({ theme: "dark" }),
    });
    expect(noToken.status).toBe(401);
    expect(errorCode(noToken.json)).toBe("core_token_required");

    const getNoToken = await rawRequest(core.port, { path: "/v1/settings", coreToken: null });
    expect(getNoToken.status).toBe(401);
    expect(errorCode(getNoToken.json)).toBe("core_token_required");

    const get = await rawRequest(core.port, { path: "/v1/settings" });
    expect(jsonRecord(get.json)).toEqual({ theme: "light" });
  });
});
