/**
 * Local Core task tests: real HTTP servers on ephemeral loopback
 * ports with an injected fake spawner emitting stream-json lines.
 * No real CLI process runs here (the live smoke covers that), no
 * sleeps, and each test starts its own core.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import type { LocalCoreConfig } from "../src/config.js";
import { createLocalCoreServer } from "../src/server.js";
import { loadCoreToken, LocalConfigStore } from "../src/store.js";
import {
  TaskRunner,
  taskkillArgv,
  type ChildProcessLike,
  type SpawnFn,
} from "../src/tasks.js";

/* ------------------------------ harness ------------------------------ */

const cleanups: Array<() => Promise<void>> = [];

/** Per-port core tokens: rawRequest attaches the right one unless a test overrides it. */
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
  const address = server.address() as AddressInfo;
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface CoreHandle {
  rootDir: string;
  dataDir: string;
  config: LocalCoreConfig;
  store: LocalConfigStore;
  port: number;
  coreToken: string;
}

async function startCore(
  overrides: { cloudBaseUrl?: string; taskRunner?: TaskRunner; allowUnpairedTasks?: boolean } = {},
): Promise<CoreHandle> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "as-local-core-tasks-"));
  const dataDir = path.join(rootDir, "data");
  const agentsDir = path.join(rootDir, "agents");
  await mkdir(agentsDir, { recursive: true });
  const config: LocalCoreConfig = {
    port: 0,
    cloudBaseUrl: overrides.cloudBaseUrl ?? `http://127.0.0.1:${await closedPort()}`,
    dataDir,
    agentsDirs: [agentsDir],
    sessionsDir: path.join(rootDir, "agentstore-home", "sessions"),
    // Pre-existing fake-spawner tests exercise execution while
    // unpaired; the D-02 gate tests below opt out explicitly.
    allowUnpairedTasks: overrides.allowUnpairedTasks ?? true,
  };
  const store = new LocalConfigStore(dataDir);
  await store.load();
  const server =
    overrides.taskRunner !== undefined
      ? createLocalCoreServer(config, store, { taskRunner: overrides.taskRunner })
      : createLocalCoreServer(config, store);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const coreToken = loadCoreToken(dataDir);
  coreTokensByPort.set(port, coreToken);
  trackCleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true });
  });
  return { rootDir, dataDir, config, store, port, coreToken };
}

function policyBody(killSwitchEnabled: boolean, ttlSeconds = 300): Record<string, unknown> {
  return {
    workspaceId: "stub-workspace",
    killSwitchEnabled,
    fetchedAt: new Date().toISOString(),
    ttlSeconds,
  };
}

async function startStubCloud(): Promise<{
  baseUrl: string;
  setPolicyResponse(status: number, body: unknown): void;
  close(): Promise<void>;
}> {
  let policyStatus = 200;
  let policyBodyText = JSON.stringify(policyBody(false));
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const pathname = (req.url ?? "").split("?")[0];
      if (pathname === "/readyz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", service: "api", version: "stub" }));
        return;
      }
      if (pathname === "/v1/devices/policy") {
        res.writeHead(policyStatus, { "content-type": "application/json" });
        res.end(policyBodyText);
        return;
      }
      if (pathname === "/v1/devices/register") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            deviceId: "12345678-1234-4234-8234-123456789abc",
            status: "active",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString(),
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "Not found." } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  trackCleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  let closed = false;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    setPolicyResponse(status: number, body: unknown): void {
      policyStatus = status;
      policyBodyText = JSON.stringify(body);
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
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

const CORE_HEADERS = { "x-agentstore-core": "1", "content-type": "application/json" };

async function postTask(core: CoreHandle, payload: unknown): Promise<RawResponse> {
  return rawRequest(core.port, {
    method: "POST",
    path: "/v1/tasks",
    headers: CORE_HEADERS,
    body: JSON.stringify(payload),
  });
}

async function getTask(core: CoreHandle, id: string): Promise<RawResponse> {
  return rawRequest(core.port, { path: `/v1/tasks/${encodeURIComponent(id)}` });
}

async function pairOk(core: CoreHandle, token: string, cloudBaseUrl: string): Promise<RawResponse> {
  return rawRequest(core.port, {
    method: "POST",
    path: "/v1/pair",
    headers: CORE_HEADERS,
    body: JSON.stringify({ token, cloudBaseUrl }),
  });
}

/* ------------------------------ fake spawner ------------------------------ */

const EXISTING_FILE = fileURLToPath(import.meta.url);

class FakeChild implements ChildProcessLike {
  pid: number | null = null;
  readonly signals: string[] = [];
  autoExitOnKill = false;
  killExitCode = 143;
  readonly stdout: AsyncIterable<string>;
  readonly stderr: AsyncIterable<string>;
  readonly exit: Promise<{ code: number | null }>;
  private readonly queue: string[] = [];
  private readonly waiters: Array<() => void> = [];
  private ended = false;
  private finished = false;
  private resolveExit!: (value: { code: number | null }) => void;

  constructor() {
    this.exit = new Promise<{ code: number | null }>((resolve) => {
      this.resolveExit = resolve;
    });
    this.stdout = this.generate();
    this.stderr = this.empty();
  }

  private async *generate(): AsyncGenerator<string> {
    for (;;) {
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }

  private async *empty(): AsyncGenerator<string> {
    return;
  }

  private wake(): void {
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const resolve of pending) resolve();
  }

  push(line: string): void {
    this.queue.push(line);
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  finish(code: number | null): void {
    if (this.finished) return;
    this.finished = true;
    this.end();
    this.resolveExit({ code });
  }

  kill(signal?: string): boolean {
    this.signals.push(signal ?? "SIGTERM");
    if (this.autoExitOnKill) this.finish(this.killExitCode);
    return true;
  }
}

interface SpawnCall {
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}

function fakeSpawner(onSpawn?: (child: FakeChild, call: SpawnCall) => void): {
  spawnFn: SpawnFn;
  calls: SpawnCall[];
  children: FakeChild[];
} {
  const calls: SpawnCall[] = [];
  const children: FakeChild[] = [];
  const spawnFn: SpawnFn = (argv, opts) => {
    const child = new FakeChild();
    const call: SpawnCall = { argv: [...argv], cwd: opts.cwd, env: { ...opts.env } };
    calls.push(call);
    children.push(child);
    onSpawn?.(child, call);
    return child;
  };
  return { spawnFn, calls, children };
}

function fakeRunner(
  fake: ReturnType<typeof fakeSpawner>,
  env: NodeJS.ProcessEnv = {},
): TaskRunner {
  return new TaskRunner({
    spawnFn: fake.spawnFn,
    resolveCliDist: () => EXISTING_FILE,
    env,
  });
}

/* ------------------------------ tests ------------------------------ */

describe("local tasks (TaskRunner over HTTP)", () => {
  it("create -> 201, SSE replay then live lines, completion parses sessionId/journal", async () => {
    const line1 = JSON.stringify({ type: "event", kind: "step.begin.completed", stepPath: "", title: "step echo" });
    const line2 = JSON.stringify({ type: "notice", text: "working" });
    const finalLine = JSON.stringify({
      type: "result",
      status: "completed",
      steps: 3,
      sessionId: "sess-123",
      journal: { runId: "run-1", changed: 2, protectedTouched: 0 },
    });
    let releaseLive!: () => void;
    const liveGate = new Promise<void>((resolve) => {
      releaseLive = resolve;
    });
    const fake = fakeSpawner((child) => {
      // Stream-json lines are newline-terminated on stdout.
      child.push(`${line1}\n`);
      void liveGate.then(() => {
        child.push(`${line2}\n`);
        child.push(`${finalLine}\n`);
        child.finish(0);
      });
    });
    // D-01 allowlist: the entry must be a real file under the task cwd.
    const taskCwd = await mkdtemp(path.join(tmpdir(), "as-task-cwd-"));
    trackCleanup(async () => {
      await rm(taskCwd, { recursive: true, force: true });
    });
    await mkdir(path.join(taskCwd, "some"), { recursive: true });
    await writeFile(path.join(taskCwd, "some", "entry.ts"), "// fixture entry\n", "utf8");
    const runner = new TaskRunner({
      spawnFn: fake.spawnFn,
      resolveCliDist: () => EXISTING_FILE,
      env: { LOCAL_CORE_TASK_CWD: taskCwd },
    });
    const core = await startCore({ taskRunner: runner });

    const created = await postTask(core, {
      task: "say hello to world",
      agentEntry: "some/entry.ts",
      mode: "plan",
    });
    expect(created.status).toBe(201);
    const createdBody = jsonRecord(created.json);
    expect(createdBody["status"]).toBe("running");
    const taskId = createdBody["taskId"] as string;
    expect(taskId.length).toBeGreaterThan(0);

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.argv).toEqual([
      EXISTING_FILE,
      "-p",
      "say hello to world",
      "--output",
      "stream-json",
      "--agent",
      "some/entry.ts",
      "--mode",
      "plan",
    ]);
    expect(fake.calls[0]?.cwd).toBe(taskCwd);

    // SSE: first line arrives from the replay buffer, the rest live.
    const sse = await fetch(`http://127.0.0.1:${core.port}/v1/tasks/${encodeURIComponent(taskId)}/events`, {
      headers: { "x-agentstore-core-token": core.coreToken },
    });
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    expect(sse.headers.get("cache-control")).toBe("no-store");
    const reader = sse.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();
    let received = "";
    const readUntil = async (needle: string): Promise<void> => {
      while (!received.includes(needle)) {
        const next = await reader!.read();
        if (next.done) break;
        received += decoder.decode(next.value, { stream: true });
      }
    };
    await readUntil(line1);
    expect(received).toContain(":ok");
    releaseLive();
    await readUntil(finalLine);
    expect(received).toContain(line2);
    await reader!.cancel().catch(() => undefined);
    reader!.releaseLock();

    await expect
      .poll(async () => {
        const res = await getTask(core, taskId);
        return jsonRecord(res.json)["status"];
      })
      .toBe("completed");

    const record = jsonRecord((await getTask(core, taskId)).json);
    expect(record["exitCode"]).toBe(0);
    expect(record["sessionId"]).toBe("sess-123");
    expect(record["journalChanged"]).toBe(2);
    expect(record["task"]).toBe("say hello to world");
    expect(record["agentEntry"]).toBe("some/entry.ts");
    expect(record["mode"]).toBe("plan");
    expect(typeof record["endedAt"]).toBe("string");

    const list = jsonRecord((await rawRequest(core.port, { path: "/v1/tasks" })).json);
    const tasks = list["tasks"] as Array<Record<string, unknown>>;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.["id"]).toBe(taskId);

    const status = jsonRecord((await rawRequest(core.port, { path: "/v1/status" })).json);
    expect(status["tasks"]).toEqual({ running: 0 });
  });

  it("exit 3 -> approval_blocked; stop after end is unchanged; unknown ids are 404", async () => {
    const fake = fakeSpawner((child) => {
      child.push(JSON.stringify({ type: "result", status: "failed", approvalBlocked: true, sessionId: "sess-3", journal: { runId: "r3", changed: 0, protectedTouched: 0 } }));
      child.finish(3);
    });
    const core = await startCore({ taskRunner: fakeRunner(fake) });

    const created = await postTask(core, { task: "needs approval" });
    expect(created.status).toBe(201);
    const taskId = jsonRecord(created.json)["taskId"] as string;

    await expect
      .poll(async () => jsonRecord((await getTask(core, taskId)).json)["status"])
      .toBe("approval_blocked");
    const record = jsonRecord((await getTask(core, taskId)).json);
    expect(record["exitCode"]).toBe(3);
    expect(record["sessionId"]).toBe("sess-3");
    expect(record["journalChanged"]).toBe(0);
    expect(record["mode"]).toBe("ask");
    expect(record["agentEntry"]).toBeNull();

    const stop = await rawRequest(core.port, {
      method: "POST",
      path: `/v1/tasks/${encodeURIComponent(taskId)}/stop`,
      headers: CORE_HEADERS,
      body: JSON.stringify({}),
    });
    expect(stop.status).toBe(200);
    expect(jsonRecord(stop.json)["status"]).toBe("approval_blocked");

    const missing = await getTask(core, "no-such-task");
    expect(missing.status).toBe(404);
    expect(errorCode(missing.json)).toBe("task_not_found");

    const missingStop = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/tasks/no-such-task/stop",
      headers: CORE_HEADERS,
      body: JSON.stringify({}),
    });
    expect(missingStop.status).toBe(404);
    expect(errorCode(missingStop.json)).toBe("task_not_found");

    const missingEvents = await rawRequest(core.port, { path: "/v1/tasks/no-such-task/events" });
    expect(missingEvents.status).toBe(404);
    expect(errorCode(missingEvents.json)).toBe("task_not_found");
  });

  it("concurrency cap: the 5th running task is 429 task_limit", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ taskRunner: fakeRunner(fake) });
    try {
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const res = await postTask(core, { task: `blocked task ${i}` });
        expect(res.status).toBe(201);
        ids.push(jsonRecord(res.json)["taskId"] as string);
      }
      expect(new Set(ids).size).toBe(4);

      const fifth = await postTask(core, { task: "one too many" });
      expect(fifth.status).toBe(429);
      expect(errorCode(fifth.json)).toBe("task_limit");
      expect(fake.calls).toHaveLength(4);

      const status = jsonRecord((await rawRequest(core.port, { path: "/v1/status" })).json);
      expect(status["tasks"]).toEqual({ running: 4 });
    } finally {
      for (const child of fake.children) child.finish(0);
    }
    await expect
      .poll(async () => {
        const res = await rawRequest(core.port, { path: "/v1/status" });
        return jsonRecord(res.json)["tasks"];
      })
      .toEqual({ running: 0 });
  });

  it("validation: empty task and bad mode are 400 validation_error, nothing spawns", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ taskRunner: fakeRunner(fake) });
    const cases: unknown[] = [
      {},
      { task: "" },
      { task: "   " },
      { task: 42 },
      { task: "x".repeat(10_001) },
      { task: "ok", mode: "bogus" },
      { task: "ok", mode: 7 },
      { task: "ok", agentEntry: "y".repeat(501) },
      { task: "ok", agentEntry: 9 },
    ];
    for (const payload of cases) {
      const res = await postTask(core, payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(errorCode(res.json)).toBe("validation_error");
    }
    const malformed = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/tasks",
      headers: CORE_HEADERS,
      body: "{not-json",
    });
    expect(malformed.status).toBe(400);
    expect(errorCode(malformed.json)).toBe("validation_error");

    const noHeader = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/tasks",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "ok" }),
    });
    expect(noHeader.status).toBe(403);
    expect(errorCode(noHeader.json)).toBe("core_header_required");
    expect(fake.calls).toHaveLength(0);
  });

  it("env scrub: the spawned child never inherits AGENTSTORE_TOKEN or other secrets", async () => {
    const fake = fakeSpawner((child) => {
      child.finish(0);
    });
    const runner = new TaskRunner({
      spawnFn: fake.spawnFn,
      resolveCliDist: () => EXISTING_FILE,
      env: process.env,
    });
    const core = await startCore({ taskRunner: runner });
    const saved = {
      token: process.env["AGENTSTORE_TOKEN"],
      home: process.env["AGENTSTORE_HOME"],
      secret: process.env["AS_TASK_TEST_SECRET"],
    };
    process.env["AGENTSTORE_TOKEN"] = "sentinel-token-must-not-leak-to-child";
    process.env["AGENTSTORE_HOME"] = "/tmp/as-task-scrub-home";
    process.env["AS_TASK_TEST_SECRET"] = "sentinel-secret-value";
    try {
      const res = await postTask(core, { task: "scrub check" });
      expect(res.status).toBe(201);
      expect(fake.calls).toHaveLength(1);
      const env = fake.calls[0]?.env ?? {};
      expect(env).not.toHaveProperty("AGENTSTORE_TOKEN");
      expect(env).not.toHaveProperty("AS_TASK_TEST_SECRET");
      expect(Object.values(env)).not.toContain("sentinel-token-must-not-leak-to-child");
      expect(env["AGENTSTORE_HOME"]).toBe("/tmp/as-task-scrub-home");
      if (process.env["PATH"] !== undefined) {
        expect(env["PATH"]).toBe(process.env["PATH"]);
      }
    } finally {
      for (const [key, value] of [
        ["AGENTSTORE_TOKEN", saved.token],
        ["AGENTSTORE_HOME", saved.home],
        ["AS_TASK_TEST_SECRET", saved.secret],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const child of fake.children) child.finish(0);
    }
  });

  it("stop kills a running task (SIGTERM recorded, status stopped)", async () => {
    const fake = fakeSpawner((child) => {
      child.autoExitOnKill = true;
    });
    const core = await startCore({ taskRunner: fakeRunner(fake) });
    const created = await postTask(core, { task: "long running task" });
    expect(created.status).toBe(201);
    const taskId = jsonRecord(created.json)["taskId"] as string;
    const child = fake.children[0];
    expect(child).toBeDefined();

    const stop = await rawRequest(core.port, {
      method: "POST",
      path: `/v1/tasks/${encodeURIComponent(taskId)}/stop`,
      headers: CORE_HEADERS,
      body: JSON.stringify({}),
    });
    expect(stop.status).toBe(200);
    expect(jsonRecord(stop.json)["status"]).toBe("stopped");
    expect(child?.signals).toContain("SIGTERM");

    await expect
      .poll(async () => jsonRecord((await getTask(core, taskId)).json)["status"])
      .toBe("stopped");
    const record = jsonRecord((await getTask(core, taskId)).json);
    expect(record["exitCode"]).toBe(143);
    expect(typeof record["endedAt"]).toBe("string");
  });

  it("policy gate: kill switch 403 and revoked device 403, nothing spawns", async () => {
    const stub = await startStubCloud();
    const fake = fakeSpawner((child) => {
      child.finish(0);
    });
    const core = await startCore({
      cloudBaseUrl: stub.baseUrl,
      taskRunner: fakeRunner(fake),
    });
    expect((await pairOk(core, "policy-task-token", stub.baseUrl)).status).toBe(200);

    const allowed = await postTask(core, { task: "allowed while policy ok" });
    expect(allowed.status).toBe(201);
    expect(fake.calls).toHaveLength(1);

    stub.setPolicyResponse(200, policyBody(true));
    const killed = await postTask(core, { task: "refused while killed" });
    expect(killed.status).toBe(403);
    expect(errorCode(killed.json)).toBe("kill_switch_active");
    expect(fake.calls).toHaveLength(1);

    stub.setPolicyResponse(200, { ...policyBody(false), deviceStatus: "revoked" });
    const revoked = await postTask(core, { task: "refused while revoked" });
    expect(revoked.status).toBe(403);
    expect(errorCode(revoked.json)).toBe("device_revoked");
    expect(fake.calls).toHaveLength(1);
  });

  it("missing CLI dist with the real spawner is 503 cli_unavailable", async () => {
    const runner = new TaskRunner({
      resolveCliDist: () => "/nonexistent-as/packages/cli/dist/cli.js",
    });
    const core = await startCore({ taskRunner: runner });
    const res = await postTask(core, { task: "cannot run anywhere" });
    expect(res.status).toBe(503);
    expect(errorCode(res.json)).toBe("cli_unavailable");
    const list = jsonRecord((await rawRequest(core.port, { path: "/v1/tasks" })).json);
    expect(list["tasks"]).toEqual([]);
  });

  it("shell carries the always-visible New task composer and its honest copy", async () => {
    const core = await startCore();
    const shell = await rawRequest(core.port, { path: "/" });
    expect(shell.status).toBe(200);
    expect(shell.text).toContain("New task");
    expect(shell.text).toContain('id="task-form"');
    expect(shell.text).toContain('id="task-input"');
    expect(shell.text).toContain('for="task-input"');
    expect(shell.text).toContain('placeholder="Agent entry path (blank = default flagship)"');
    expect(shell.text).toContain('<option value="ask" selected>Ask before acting</option>');
    expect(shell.text).toContain('<option value="plan">Plan first</option>');
    expect(shell.text).toContain('<option value="edit">Edit files automatically</option>');
    expect(shell.text).toContain('<option value="auto">Work on its own</option>');
    expect(shell.text).toContain('<option value="restricted">Restricted</option>');
    expect(shell.text).toContain("Start task");
    expect(shell.text).toContain("Stop task");
    expect(shell.text).toContain('id="tasks-list"');
    expect(shell.text).toContain(
      "Runs on this device through the agentstore harness. Approvals are denied in headless runs unless they are low-risk in Auto mode. Files changed are journaled — undo in the CLI with /undo.",
    );

    const js = await rawRequest(core.port, { path: "/app.js" });
    expect(js.status).toBe(200);
    // SSE goes through fetch + ReadableStream (token header), not EventSource.
    expect(js.text).toContain("openSse");
    expect(js.text).toContain("ReadableStream");
    expect(js.text).not.toContain("new EventSource");
    expect(js.text).toContain("/v1/tasks");
    expect(js.text).toContain("/events");

    const status = jsonRecord((await rawRequest(core.port, { path: "/v1/status" })).json);
    expect(status["tasks"]).toEqual({ running: 0 });
  });

  /* ---------------- D-01/D-02 + D-08 security slice ---------------- */

  it("core token gate on task creation: missing 401, wrong 403, nothing spawns", async () => {
    const fake = fakeSpawner((child) => child.finish(0));
    const core = await startCore({ taskRunner: fakeRunner(fake) });
    const body = JSON.stringify({ task: "gated" });

    const missing = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/tasks",
      headers: CORE_HEADERS,
      coreToken: null,
      body,
    });
    expect(missing.status).toBe(401);
    expect(errorCode(missing.json)).toBe("core_token_required");

    const wrong = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/tasks",
      headers: CORE_HEADERS,
      coreToken: "a".repeat(64),
      body,
    });
    expect(wrong.status).toBe(403);
    expect(errorCode(wrong.json)).toBe("core_token_invalid");
    expect(fake.calls).toHaveLength(0);

    const ok = await postTask(core, { task: "gated" });
    expect(ok.status).toBe(201);
    expect(fake.calls).toHaveLength(1);
  });

  it("unpaired execution: 403 not_paired, allowed only with LOCAL_CORE_ALLOW_UNPAIRED_TASKS=1", async () => {
    const fake = fakeSpawner((child) => child.finish(0));
    const core = await startCore({ taskRunner: fakeRunner(fake), allowUnpairedTasks: false });

    const status = jsonRecord((await rawRequest(core.port, { path: "/v1/status" })).json);
    expect(status["unpairedTasksAllowed"]).toBe(false);

    const refused = await postTask(core, { task: "unpaired task" });
    expect(refused.status).toBe(403);
    expect(errorCode(refused.json)).toBe("not_paired");
    expect(fake.calls).toHaveLength(0);

    const saved = process.env["LOCAL_CORE_ALLOW_UNPAIRED_TASKS"];
    process.env["LOCAL_CORE_ALLOW_UNPAIRED_TASKS"] = "1";
    try {
      const allowed = await postTask(core, { task: "unpaired task" });
      expect(allowed.status).toBe(201);
      expect(fake.calls).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env["LOCAL_CORE_ALLOW_UNPAIRED_TASKS"];
      else process.env["LOCAL_CORE_ALLOW_UNPAIRED_TASKS"] = saved;
    }
  });

  it("paired + unreachable cloud with no fresh cache: 503 policy_expired, nothing spawns", async () => {
    const stub = await startStubCloud();
    stub.setPolicyResponse(200, policyBody(false, 0));
    const fake = fakeSpawner((child) => child.finish(0));
    const core = await startCore({ cloudBaseUrl: stub.baseUrl, taskRunner: fakeRunner(fake) });
    expect((await pairOk(core, "unreachable-task-token", stub.baseUrl)).status).toBe(200);

    await stub.close();
    const refused = await postTask(core, { task: "offline task" });
    expect(refused.status).toBe(503);
    expect(errorCode(refused.json)).toBe("policy_expired");
    expect(fake.calls).toHaveLength(0);
  });

  it("paired + unreachable cloud with fresh kill cache: cached kill still refuses (403)", async () => {
    const stub = await startStubCloud();
    const fake = fakeSpawner((child) => child.finish(0));
    const core = await startCore({ cloudBaseUrl: stub.baseUrl, taskRunner: fakeRunner(fake) });
    expect((await pairOk(core, "fresh-kill-task-token", stub.baseUrl)).status).toBe(200);

    stub.setPolicyResponse(200, policyBody(true));
    const killed = await postTask(core, { task: "refused while killed" });
    expect(killed.status).toBe(403);
    expect(errorCode(killed.json)).toBe("kill_switch_active");

    await stub.close();
    const stillKilled = await postTask(core, { task: "refused from cache" });
    expect(stillKilled.status).toBe(403);
    expect(errorCode(stillKilled.json)).toBe("kill_switch_active");
    expect(fake.calls).toHaveLength(0);
  });

  it("entry allowlist: inside cwd ok, outside/missing/symlink-escape 400 entry_not_allowed, env roots ok", async () => {
    const fake = fakeSpawner((child) => child.finish(0));
    const env: NodeJS.ProcessEnv = {};
    const core = await startCore({ taskRunner: fakeRunner(fake, env) });
    const taskCwd = path.join(core.rootDir, "work");
    const outsideDir = path.join(core.rootDir, "outside");
    await mkdir(taskCwd, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(taskCwd, "agent.ts"), "// inside\n", "utf8");
    await writeFile(path.join(outsideDir, "evil.ts"), "// outside\n", "utf8");
    env["LOCAL_CORE_TASK_CWD"] = taskCwd;

    const inside = await postTask(core, { task: "inside entry", agentEntry: "agent.ts" });
    expect(inside.status).toBe(201);
    expect(fake.calls.at(-1)?.argv).toContain("agent.ts");

    const outside = await postTask(core, {
      task: "outside entry",
      agentEntry: path.join(outsideDir, "evil.ts"),
    });
    expect(outside.status).toBe(400);
    expect(errorCode(outside.json)).toBe("entry_not_allowed");

    const missing = await postTask(core, { task: "missing entry", agentEntry: "missing.ts" });
    expect(missing.status).toBe(400);
    expect(errorCode(missing.json)).toBe("entry_not_allowed");

    // Blank entry (flagship default) stays allowed.
    const blank = await postTask(core, { task: "blank entry" });
    expect(blank.status).toBe(201);

    // Repo flagship entries are allowed roots (derived from the CLI dist).
    const flagship = path.join(
      path.dirname(EXISTING_FILE),
      "..",
      "..",
      "..",
      "agents",
      "flagship",
      "research-analyst-ts",
      "src",
      "agent.ts",
    );
    const flagshipRes = await postTask(core, { task: "flagship entry", agentEntry: flagship });
    expect(flagshipRes.status).toBe(201);

    // Env-configured roots extend the allowlist.
    env["LOCAL_CORE_AGENT_ROOTS"] = outsideDir;
    const envRootRes = await postTask(core, {
      task: "env root entry",
      agentEntry: path.join(outsideDir, "evil.ts"),
    });
    expect(envRootRes.status).toBe(201);
    delete env["LOCAL_CORE_AGENT_ROOTS"];

    let symlinkCreated = false;
    try {
      await symlink(path.join(outsideDir, "evil.ts"), path.join(taskCwd, "link.ts"), "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const escaped = await postTask(core, { task: "symlink entry", agentEntry: "link.ts" });
      expect(escaped.status).toBe(400);
      expect(errorCode(escaped.json)).toBe("entry_not_allowed");
    }
  });

  it("tree kill: stop goes through the injectable kill fn with the child pid", async () => {
    const fake = fakeSpawner();
    const killCalls: Array<{ pid: number; signal?: string }> = [];
    const runner = new TaskRunner({
      spawnFn: fake.spawnFn,
      resolveCliDist: () => EXISTING_FILE,
      env: {},
      killGraceMs: 20,
      killTreeFn: (pid, signal) => {
        killCalls.push({ pid, signal });
        return true;
      },
    });
    const core = await startCore({ taskRunner: runner });
    const created = await postTask(core, { task: "tree kill me" });
    expect(created.status).toBe(201);
    const taskId = jsonRecord(created.json)["taskId"] as string;
    const child = fake.children[0];
    expect(child).toBeDefined();
    if (child) child.pid = 424242;

    const stop = await rawRequest(core.port, {
      method: "POST",
      path: `/v1/tasks/${encodeURIComponent(taskId)}/stop`,
      headers: CORE_HEADERS,
      body: JSON.stringify({}),
    });
    expect(stop.status).toBe(200);
    // SIGTERM tree kill first; the fake ignores it, so the grace timer
    // escalates to SIGKILL — both through the tree-kill seam.
    expect(killCalls).toEqual([
      { pid: 424242, signal: "SIGTERM" },
      { pid: 424242, signal: "SIGKILL" },
    ]);
    // Tree kill delivered: no fallback direct-child kill.
    expect(child?.signals).toEqual([]);
    // The Windows argv the default impl builds for that pid.
    expect(taskkillArgv(424242)).toEqual(["/PID", "424242", "/T", "/F"]);
    child?.finish(143);
  });

  it("line cap: a >64 KiB stdout line is truncated with exactly one synth note", async () => {
    const fake = fakeSpawner((child) => {
      child.push(`${"x".repeat(70_000)}\n`);
      child.push(`${JSON.stringify({ type: "result", status: "completed" })}\n`);
      child.finish(0);
    });
    const runner = fakeRunner(fake);
    const core = await startCore({ taskRunner: runner });
    const created = await postTask(core, { task: "loud task" });
    expect(created.status).toBe(201);
    const taskId = jsonRecord(created.json)["taskId"] as string;

    await expect
      .poll(async () => jsonRecord((await getTask(core, taskId)).json)["status"])
      .toBe("completed");

    const events = runner.getEvents(taskId);
    expect(events).toBeDefined();
    const lines = events?.lines ?? [];
    const notes = lines.filter((line) => line.includes("64 KiB"));
    expect(notes).toHaveLength(1);
    const longest = Math.max(...lines.map((line) => line.length));
    expect(longest).toBeLessThanOrEqual(64 * 1024);
  });

  it("line cap: an unterminated >64 KiB line is discarded to its end with one synth note", async () => {
    const fake = fakeSpawner((child) => {
      child.push("y".repeat(70_000));
      child.finish(0);
    });
    const runner = fakeRunner(fake);
    const core = await startCore({ taskRunner: runner });
    const created = await postTask(core, { task: "endless line" });
    expect(created.status).toBe(201);
    const taskId = jsonRecord(created.json)["taskId"] as string;

    await expect
      .poll(async () => jsonRecord((await getTask(core, taskId)).json)["status"])
      .toBe("completed");

    const lines = runner.getEvents(taskId)?.lines ?? [];
    expect(lines.filter((line) => line.includes("64 KiB"))).toHaveLength(1);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(64 * 1024);
  });
});
