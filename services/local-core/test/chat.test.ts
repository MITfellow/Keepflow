/**
 * Local Core chat tests: real HTTP servers on ephemeral loopback ports
 * with an injected fake harness-server spawner (scriptable stdin/stdout,
 * captured command lines). No real CLI process runs here (the live smoke
 * covers that), no sleeps, and each test starts its own core.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import type { LocalCoreConfig } from "../src/config.js";
import { ChatRunner, type ChatChildLike, type ChatSpawnFn } from "../src/chat.js";
import { createLocalCoreServer } from "../src/server.js";
import { loadCoreToken, LocalConfigStore } from "../src/store.js";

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
  overrides: { cloudBaseUrl?: string; chatRunner?: ChatRunner; allowUnpairedTasks?: boolean } = {},
): Promise<CoreHandle> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "as-local-core-chat-"));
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
    overrides.chatRunner !== undefined
      ? createLocalCoreServer(config, store, { chatRunner: overrides.chatRunner })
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

async function postChat(core: CoreHandle, payload: unknown): Promise<RawResponse> {
  return rawRequest(core.port, {
    method: "POST",
    path: "/v1/chat",
    headers: CORE_HEADERS,
    body: JSON.stringify(payload),
  });
}

async function getChat(core: CoreHandle, id: string): Promise<RawResponse> {
  return rawRequest(core.port, { path: `/v1/chat/${encodeURIComponent(id)}` });
}

async function postChatAction(
  core: CoreHandle,
  id: string,
  action: string,
  payload: unknown = {},
): Promise<RawResponse> {
  return rawRequest(core.port, {
    method: "POST",
    path: `/v1/chat/${encodeURIComponent(id)}/${action}`,
    headers: CORE_HEADERS,
    body: JSON.stringify(payload),
  });
}

async function pairOk(core: CoreHandle, token: string, cloudBaseUrl: string): Promise<RawResponse> {
  return rawRequest(core.port, {
    method: "POST",
    path: "/v1/pair",
    headers: CORE_HEADERS,
    body: JSON.stringify({ token, cloudBaseUrl }),
  });
}

/* ------------------------------ fake harness child ------------------------------ */

const EXISTING_FILE = fileURLToPath(import.meta.url);

class LineQueue implements AsyncIterable<string> {
  private readonly queue: string[] = [];
  private readonly waiters: Array<() => void> = [];
  private ended = false;

  push(line: string): void {
    this.queue.push(line);
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  private wake(): void {
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const resolve of pending) resolve();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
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
}

class FakeChatChild implements ChatChildLike {
  pid: number | null = null;
  readonly stdinLines: string[] = [];
  readonly signals: string[] = [];
  autoExitOnKill = false;
  readonly exit: Promise<{ code: number | null }>;
  readonly stdin: { write(chunk: string): unknown };
  readonly stdout = new LineQueue();
  readonly stderr = new LineQueue();
  private stdinBuffer = "";
  private finished = false;
  private resolveExit!: (value: { code: number | null }) => void;

  constructor() {
    this.exit = new Promise<{ code: number | null }>((resolve) => {
      this.resolveExit = resolve;
    });
    this.stdin = {
      write: (chunk: string) => {
        this.stdinBuffer += chunk;
        let newlineIndex = this.stdinBuffer.indexOf("\n");
        while (newlineIndex >= 0) {
          this.stdinLines.push(this.stdinBuffer.slice(0, newlineIndex));
          this.stdinBuffer = this.stdinBuffer.slice(newlineIndex + 1);
          newlineIndex = this.stdinBuffer.indexOf("\n");
        }
        return true;
      },
    };
  }

  pushStdout(line: string): void {
    this.stdout.push(line.endsWith("\n") ? line : `${line}\n`);
  }

  pushStderr(line: string): void {
    this.stderr.push(line.endsWith("\n") ? line : `${line}\n`);
  }

  finish(code: number | null): void {
    if (this.finished) return;
    this.finished = true;
    this.stdout.end();
    this.stderr.end();
    this.resolveExit({ code });
  }

  kill(signal?: string): boolean {
    this.signals.push(signal ?? "SIGTERM");
    if (this.autoExitOnKill) this.finish(143);
    return true;
  }

  lastCommand(): Record<string, unknown> | undefined {
    const raw = this.stdinLines.at(-1);
    if (raw === undefined) return undefined;
    return JSON.parse(raw) as Record<string, unknown>;
  }
}

interface SpawnCall {
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}

function fakeSpawner(): { spawnFn: ChatSpawnFn; calls: SpawnCall[]; children: FakeChatChild[] } {
  const calls: SpawnCall[] = [];
  const children: FakeChatChild[] = [];
  const spawnFn: ChatSpawnFn = (argv, opts) => {
    const child = new FakeChatChild();
    calls.push({ argv: [...argv], cwd: opts.cwd, env: { ...opts.env } });
    children.push(child);
    return child;
  };
  return { spawnFn, calls, children };
}

function fakeRunner(
  fake: ReturnType<typeof fakeSpawner>,
  opts: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    sessionsDir?: string;
    killGraceMs?: number;
    killTreeFn?: (pid: number, signal?: string) => boolean;
  } = {},
): ChatRunner {
  return new ChatRunner({
    spawnFn: fake.spawnFn,
    resolveCliDist: () => EXISTING_FILE,
    env: opts.env ?? {},
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.sessionsDir !== undefined ? { sessionsDir: opts.sessionsDir } : {}),
    ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    ...(opts.killTreeFn !== undefined ? { killTreeFn: opts.killTreeFn } : {}),
  });
}

const STARTED_LINE = JSON.stringify({
  type: "started",
  sessionId: "sess-abc",
  entry: "/agents/hello.ts",
  mode: "plan",
  cwd: "/work/chat-cwd",
});
const RESULT_LINE = JSON.stringify({
  type: "result",
  status: "completed",
  sessionId: "sess-abc",
  runId: "run-1",
  steps: 2,
  journal: { runId: "run-1", changed: 1, protectedTouched: 0 },
  output: { greeting: "Hello world" },
});

async function createReadyChat(
  core: CoreHandle,
  fake: ReturnType<typeof fakeSpawner>,
  payload: unknown = {},
): Promise<string> {
  const created = await postChat(core, payload);
  expect(created.status).toBe(201);
  const id = jsonRecord(created.json)["id"] as string;
  const child = fake.children.at(-1);
  expect(child).toBeDefined();
  child?.pushStdout(STARTED_LINE);
  await expect
    .poll(async () => jsonRecord((await getChat(core, id)).json)["status"])
    .toBe("ready");
  return id;
}

async function readSseUntil(
  core: CoreHandle,
  chatId: string,
  ...needles: string[]
): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${core.port}/v1/chat/${encodeURIComponent(chatId)}/events`, {
    headers: { "x-agentstore-core-token": core.coreToken },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  expect(res.headers.get("cache-control")).toBe("no-store");
  const reader = res.body?.getReader();
  expect(reader).toBeDefined();
  const decoder = new TextDecoder();
  let received = "";
  const allPresent = (): boolean => needles.every((needle) => received.includes(needle));
  while (!allPresent()) {
    const next = await reader!.read();
    if (next.done) break;
    received += decoder.decode(next.value, { stream: true });
  }
  await reader!.cancel().catch(() => undefined);
  reader!.releaseLock();
  return received;
}

/* ------------------------------ tests ------------------------------ */

describe("local chat sessions (ChatRunner over HTTP)", () => {
  it("create spawns harness-server with scrubbed env + start cmd; started event makes it ready", async () => {
    const fake = fakeSpawner();
    const runner = new ChatRunner({
      spawnFn: fake.spawnFn,
      resolveCliDist: () => EXISTING_FILE,
      env: {
        PATH: "/usr/bin",
        AGENTSTORE_TOKEN: "sentinel-chat-token-must-not-leak",
        AGENTSTORE_HOME: "/different-home",
        AS_CHAT_SECRET: "sentinel",
      },
      sessionsDir: "/sess-home/sessions",
    });
    const core = await startCore({ chatRunner: runner });
    // D-01 allowlist: the entry must be a real file under the chat cwd.
    await writeFile(path.join(core.rootDir, "entry.ts"), "// fixture entry\n", "utf8");

    const created = await postChat(core, {
      agentEntry: "entry.ts",
      cwd: core.rootDir,
      mode: "plan",
    });
    expect(created.status).toBe(201);
    const record = jsonRecord(created.json);
    expect(record["status"]).toBe("starting");
    expect(record["agentEntry"]).toBe("entry.ts");
    expect(record["cwd"]).toBe(core.rootDir);
    expect(record["mode"]).toBe("plan");
    expect(record["sessionId"]).toBeNull();
    expect(typeof record["createdAt"]).toBe("string");
    expect(typeof record["lastEventAt"]).toBe("string");
    const chatId = record["id"] as string;

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.argv).toEqual([EXISTING_FILE, "harness-server"]);
    expect(fake.calls[0]?.cwd).toBe(core.rootDir);
    const env = fake.calls[0]?.env ?? {};
    expect(env["AGENTSTORE_HOME"]).toBe(path.dirname(path.resolve("/sess-home/sessions")));
    expect(env).not.toHaveProperty("AGENTSTORE_TOKEN");
    expect(env).not.toHaveProperty("AS_CHAT_SECRET");
    expect(Object.values(env)).not.toContain("sentinel-chat-token-must-not-leak");

    const child = fake.children[0];
    expect(child?.lastCommand()).toEqual({
      cmd: "start",
      type: "start",
      entry: "entry.ts",
      cwd: core.rootDir,
      mode: "plan",
      home: path.dirname(path.resolve("/sess-home/sessions")),
    });

    child?.pushStdout(STARTED_LINE);
    await expect
      .poll(async () => jsonRecord((await getChat(core, chatId)).json)["status"])
      .toBe("ready");
    const ready = jsonRecord((await getChat(core, chatId)).json);
    expect(ready["sessionId"]).toBe("sess-abc");
    expect(ready["agentEntry"]).toBe("/agents/hello.ts");
    expect(ready["mode"]).toBe("plan");
    expect(ready["cwd"]).toBe("/work/chat-cwd");

    const status = jsonRecord((await rawRequest(core.port, { path: "/v1/status" })).json);
    expect(status["chat"]).toEqual({ active: 1 });
    const list = jsonRecord((await rawRequest(core.port, { path: "/v1/chat" })).json);
    expect((list["chats"] as unknown[])).toHaveLength(1);
    child?.finish(0);
  });

  it("message writes the task cmd; SSE replays buffered events then streams live ones", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    await writeFile(path.join(core.rootDir, "entry.ts"), "// fixture entry\n", "utf8");
    const chatId = await createReadyChat(core, fake, {
      agentEntry: "entry.ts",
      cwd: core.rootDir,
    });
    const child = fake.children[0];
    expect(child).toBeDefined();

    child?.pushStdout(JSON.stringify({ type: "line", text: "first buffered" }));
    const sent = await postChatAction(core, chatId, "messages", { text: "say hello" });
    expect(sent.status).toBe(202);
    expect(sent.json).toEqual({ accepted: true });
    expect(child?.lastCommand()).toEqual({ cmd: "task", type: "task", text: "say hello" });
    expect(jsonRecord((await getChat(core, chatId)).json)["status"]).toBe("running");

    const ssePromise = readSseUntil(core, chatId, "first buffered");
    // Live events after the replay.
    child?.pushStdout(JSON.stringify({ type: "line", text: "second live" }));
    child?.pushStdout(RESULT_LINE);
    const received = await ssePromise;
    expect(received).toContain(":ok");
    expect(received).toContain(STARTED_LINE);
    expect(received).toContain("second live");
    expect(received.indexOf("first buffered")).toBeLessThan(received.indexOf("second live"));

    await expect
      .poll(async () => jsonRecord((await getChat(core, chatId)).json)["status"])
      .toBe("ready");

    // Busy cleared by the result: a follow-up message is accepted again.
    const again = await postChatAction(core, chatId, "messages", { text: "and again" });
    expect(again.status).toBe(202);
    expect(child?.lastCommand()).toEqual({ cmd: "task", type: "task", text: "and again" });
    child?.finish(0);
  });

  it("a second message while busy is 409 busy and writes nothing", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const chatId = await createReadyChat(core, fake);
    const child = fake.children[0];

    const first = await postChatAction(core, chatId, "messages", { text: "working on it" });
    expect(first.status).toBe(202);
    const commandsBefore = child?.stdinLines.length ?? 0;

    const second = await postChatAction(core, chatId, "messages", { text: "too soon" });
    expect(second.status).toBe(409);
    expect(errorCode(second.json)).toBe("busy");
    expect(child?.stdinLines.length).toBe(commandsBefore);

    child?.pushStdout(RESULT_LINE);
    await expect
      .poll(async () => jsonRecord((await getChat(core, chatId)).json)["status"])
      .toBe("ready");
    child?.finish(0);
  });

  it("approve forwards the exact JSON; bad decisions are 400", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const chatId = await createReadyChat(core, fake);
    const child = fake.children[0];

    await postChatAction(core, chatId, "messages", { text: "please send" });
    child?.pushStdout(
      JSON.stringify({
        type: "approval",
        approvalId: "ap-1",
        title: "Send message",
        detail: "hello body",
        risk: "medium",
        scopes: ["once", "deny", "task", "project"],
      }),
    );

    const approved = await postChatAction(core, chatId, "approve", {
      approvalId: "ap-1",
      decision: "project",
    });
    expect(approved.status).toBe(200);
    expect(approved.json).toEqual({ accepted: true });
    expect(child?.lastCommand()).toEqual({
      cmd: "approve",
      type: "approve",
      approvalId: "ap-1",
      decision: "project",
    });

    const bad = await postChatAction(core, chatId, "approve", {
      approvalId: "ap-1",
      decision: "whenever",
    });
    expect(bad.status).toBe(400);
    expect(errorCode(bad.json)).toBe("validation_error");
    const noId = await postChatAction(core, chatId, "approve", { decision: "deny" });
    expect(noId.status).toBe(400);
    child?.finish(0);
  });

  it("stop and undo forward their commands and stay on the same chat", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const chatId = await createReadyChat(core, fake);
    const child = fake.children[0];

    await postChatAction(core, chatId, "messages", { text: "long task" });
    const stopped = await postChatAction(core, chatId, "stop");
    expect(stopped.status).toBe(200);
    expect(jsonRecord(stopped.json)["id"]).toBe(chatId);
    expect(child?.lastCommand()).toEqual({ cmd: "stop", type: "stop" });
    // Busy clears at stop (steer = stop + send must not race the
    // harness's stopped event), so a follow-up message is accepted.
    const afterStop = await postChatAction(core, chatId, "messages", { text: "steered" });
    expect(afterStop.status).toBe(202);
    expect(child?.lastCommand()).toEqual({ cmd: "task", type: "task", text: "steered" });

    child?.pushStdout(JSON.stringify({ type: "stopped" }));
    await expect
      .poll(async () => jsonRecord((await getChat(core, chatId)).json)["status"])
      .toBe("ready");

    const undone = await postChatAction(core, chatId, "undo");
    expect(undone.status).toBe(200);
    expect(undone.json).toEqual({ accepted: true });
    expect(child?.lastCommand()).toEqual({ cmd: "undo", type: "undo" });
    child?.finish(0);
  });

  it("close writes shutdown, removes the record, and SIGKILLs a child that ignores it", async () => {
    const fake = fakeSpawner();
    const core = await startCore({
      chatRunner: fakeRunner(fake, { killGraceMs: 30 }),
    });
    const chatId = await createReadyChat(core, fake);
    const child = fake.children[0];

    // No body on DELETE: Node's HTTP parser rejects chunked DELETE
    // bodies before routing (browsers likewise send DELETE bodyless).
    const closed = await rawRequest(core.port, {
      method: "DELETE",
      path: `/v1/chat/${encodeURIComponent(chatId)}`,
      headers: CORE_HEADERS,
    });
    expect(closed.status).toBe(200);
    expect(closed.json).toEqual({ closed: true });
    expect(child?.lastCommand()).toEqual({ cmd: "shutdown", type: "shutdown" });

    const gone = await getChat(core, chatId);
    expect(gone.status).toBe(404);
    expect(errorCode(gone.json)).toBe("chat_not_found");

    await expect.poll(() => child?.signals.includes("SIGKILL") ?? false).toBe(true);
    child?.finish(0);
  });

  it("cap: the 4th live chat is 429 chat_limit", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    try {
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const res = await postChat(core, {});
        expect(res.status).toBe(201);
        ids.push(jsonRecord(res.json)["id"] as string);
      }
      expect(new Set(ids).size).toBe(3);

      const fourth = await postChat(core, {});
      expect(fourth.status).toBe(429);
      expect(errorCode(fourth.json)).toBe("chat_limit");
      expect(fake.calls).toHaveLength(3);

      const status = jsonRecord((await rawRequest(core.port, { path: "/v1/status" })).json);
      expect(status["chat"]).toEqual({ active: 3 });
    } finally {
      for (const child of fake.children) child.finish(0);
    }
  });

  it("policy gate: kill switch 403 and revoked device 403, nothing spawns", async () => {
    const stub = await startStubCloud();
    const fake = fakeSpawner();
    const core = await startCore({
      cloudBaseUrl: stub.baseUrl,
      chatRunner: fakeRunner(fake),
    });
    expect((await pairOk(core, "policy-chat-token", stub.baseUrl)).status).toBe(200);

    const allowed = await postChat(core, {});
    expect(allowed.status).toBe(201);
    expect(fake.calls).toHaveLength(1);

    stub.setPolicyResponse(200, policyBody(true));
    const killed = await postChat(core, {});
    expect(killed.status).toBe(403);
    expect(errorCode(killed.json)).toBe("kill_switch_active");
    expect(fake.calls).toHaveLength(1);

    stub.setPolicyResponse(200, { ...policyBody(false), deviceStatus: "revoked" });
    const revoked = await postChat(core, {});
    expect(revoked.status).toBe(403);
    expect(errorCode(revoked.json)).toBe("device_revoked");
    expect(fake.calls).toHaveLength(1);
    fake.children[0]?.finish(0);
  });

  it("unexpected harness exit marks the chat error and synthesizes harness_exited with the stderr tail", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const chatId = await createReadyChat(core, fake);
    const child = fake.children[0];

    await postChatAction(core, chatId, "messages", { text: "crash now" });
    child?.pushStderr("boom: harness exploded");
    child?.finish(1);

    await expect
      .poll(async () => jsonRecord((await getChat(core, chatId)).json)["status"])
      .toBe("error");

    const received = await readSseUntil(core, chatId, "harness_exited", "boom: harness exploded");
    expect(received).toContain('"code":"harness_exited"');
  });

  it("malformed stdout lines surface as sanitized {type:line} events", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const chatId = await createReadyChat(core, fake);
    const child = fake.children[0];

    child?.pushStdout("not json at all");
    const received = await readSseUntil(core, chatId, "not json at all");
    expect(received).toContain('"type":"line"');
    child?.finish(0);
  });

  it("unknown chat ids are 404 chat_not_found on every chat route", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const missing = "no-such-chat";

    const detail = await getChat(core, missing);
    expect(detail.status).toBe(404);
    expect(errorCode(detail.json)).toBe("chat_not_found");

    for (const action of ["messages", "approve", "stop", "undo"]) {
      const res = await postChatAction(core, missing, action, { text: "hi", approvalId: "a", decision: "deny" });
      expect(res.status, action).toBe(404);
      expect(errorCode(res.json)).toBe("chat_not_found");
    }

    const closed = await rawRequest(core.port, {
      method: "DELETE",
      path: `/v1/chat/${encodeURIComponent(missing)}`,
      headers: CORE_HEADERS,
    });
    expect(closed.status).toBe(404);
    expect(errorCode(closed.json)).toBe("chat_not_found");

    const events = await rawRequest(core.port, { path: `/v1/chat/${missing}/events` });
    expect(events.status).toBe(404);
    expect(errorCode(events.json)).toBe("chat_not_found");
    expect(fake.calls).toHaveLength(0);
  });

  it("validation: bad mode/entry and empty or oversized messages are 400, nothing spawns or writes", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const badCreates: unknown[] = [
      { mode: "bogus" },
      { mode: 7 },
      { agentEntry: "y".repeat(501) },
      { agentEntry: 9 },
      { cwd: "   " },
      { cwd: "z".repeat(1025) },
    ];
    for (const payload of badCreates) {
      const res = await postChat(core, payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(errorCode(res.json)).toBe("validation_error");
    }
    expect(fake.calls).toHaveLength(0);

    const chatId = await createReadyChat(core, fake);
    const child = fake.children[0];
    const commandsBefore = child?.stdinLines.length ?? 0;
    for (const payload of [{}, { text: "" }, { text: "   " }, { text: 42 }, { text: "x".repeat(10_001) }]) {
      const res = await postChatAction(core, chatId, "messages", payload);
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(errorCode(res.json)).toBe("validation_error");
    }
    expect(child?.stdinLines.length).toBe(commandsBefore);
    child?.finish(0);
  });

  it("blank agentEntry resolves the flagship entry under cwd (mirrors harness resolveHarnessEntry)", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const projectDir = await mkdtemp(path.join(tmpdir(), "as-chat-flagship-"));
    trackCleanup(async () => {
      await rm(projectDir, { recursive: true, force: true });
    });
    const flagshipEntry = path.join(projectDir, "agents", "flagship", "hello", "agent.ts");
    await mkdir(path.dirname(flagshipEntry), { recursive: true });
    await writeFile(flagshipEntry, "// fixture entry\n", "utf8");

    const created = await postChat(core, { cwd: projectDir });
    expect(created.status).toBe(201);
    // The record keeps the blank entry until the harness echoes the
    // resolved one back on `started`.
    expect(jsonRecord(created.json)["agentEntry"]).toBe("");
    expect(fake.children[0]?.lastCommand()).toEqual({
      cmd: "start",
      type: "start",
      entry: flagshipEntry,
      cwd: projectDir,
      mode: "ask",
    });
    fake.children[0]?.finish(0);
  });

  it("missing CLI dist with the real spawner is 503 cli_unavailable", async () => {
    const runner = new ChatRunner({
      resolveCliDist: () => "/nonexistent-as/packages/cli/dist/cli.js",
    });
    const core = await startCore({ chatRunner: runner });
    const res = await postChat(core, {});
    expect(res.status).toBe(503);
    expect(errorCode(res.json)).toBe("cli_unavailable");
    const list = jsonRecord((await rawRequest(core.port, { path: "/v1/chat" })).json);
    expect(list["chats"]).toEqual([]);
  });

  it("mutations without the core header are refused by the guard (DELETE included)", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const chatId = await createReadyChat(core, fake);

    const noHeaderPost = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/chat",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(noHeaderPost.status).toBe(403);
    expect(errorCode(noHeaderPost.json)).toBe("core_header_required");

    const noHeaderDelete = await rawRequest(core.port, {
      method: "DELETE",
      path: `/v1/chat/${encodeURIComponent(chatId)}`,
      headers: { "content-type": "application/json" },
    });
    expect(noHeaderDelete.status).toBe(403);
    expect(errorCode(noHeaderDelete.json)).toBe("core_header_required");
    expect(fake.calls).toHaveLength(1);
    fake.children[0]?.finish(0);
  });

  /* ---------------- D-01/D-02 + D-08 security slice ---------------- */

  it("core token gate on chat creation: missing 401, wrong 403, nothing spawns", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const body = JSON.stringify({});

    const missing = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/chat",
      headers: CORE_HEADERS,
      coreToken: null,
      body,
    });
    expect(missing.status).toBe(401);
    expect(errorCode(missing.json)).toBe("core_token_required");

    const wrong = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/chat",
      headers: CORE_HEADERS,
      coreToken: "b".repeat(64),
      body,
    });
    expect(wrong.status).toBe(403);
    expect(errorCode(wrong.json)).toBe("core_token_invalid");
    expect(fake.calls).toHaveLength(0);
  });

  it("unpaired chat: 403 not_paired, allowed only with LOCAL_CORE_ALLOW_UNPAIRED_TASKS=1", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake), allowUnpairedTasks: false });

    const refused = await postChat(core, {});
    expect(refused.status).toBe(403);
    expect(errorCode(refused.json)).toBe("not_paired");
    expect(fake.calls).toHaveLength(0);

    const saved = process.env["LOCAL_CORE_ALLOW_UNPAIRED_TASKS"];
    process.env["LOCAL_CORE_ALLOW_UNPAIRED_TASKS"] = "1";
    try {
      const allowed = await postChat(core, {});
      expect(allowed.status).toBe(201);
      expect(fake.calls).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env["LOCAL_CORE_ALLOW_UNPAIRED_TASKS"];
      else process.env["LOCAL_CORE_ALLOW_UNPAIRED_TASKS"] = saved;
      fake.children[0]?.finish(0);
    }
  });

  it("paired + unreachable cloud with no fresh cache: 503 policy_expired, nothing spawns", async () => {
    const stub = await startStubCloud();
    stub.setPolicyResponse(200, policyBody(false, 0));
    const fake = fakeSpawner();
    const core = await startCore({ cloudBaseUrl: stub.baseUrl, chatRunner: fakeRunner(fake) });
    expect((await pairOk(core, "unreachable-chat-token", stub.baseUrl)).status).toBe(200);

    await stub.close();
    const refused = await postChat(core, {});
    expect(refused.status).toBe(503);
    expect(errorCode(refused.json)).toBe("policy_expired");
    expect(fake.calls).toHaveLength(0);
  });

  it("entry allowlist: inside cwd ok, outside/missing/symlink-escape 400 entry_not_allowed, blank ok", async () => {
    const fake = fakeSpawner();
    const core = await startCore({ chatRunner: fakeRunner(fake) });
    const taskCwd = path.join(core.rootDir, "work");
    const outsideDir = path.join(core.rootDir, "outside");
    await mkdir(taskCwd, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(taskCwd, "entry.ts"), "// inside\n", "utf8");
    await writeFile(path.join(outsideDir, "evil.ts"), "// outside\n", "utf8");

    const inside = await postChat(core, { agentEntry: "entry.ts", cwd: taskCwd });
    expect(inside.status).toBe(201);
    expect(fake.children[0]?.lastCommand()).toMatchObject({ entry: "entry.ts", cwd: taskCwd });
    fake.children[0]?.finish(0);

    const outside = await postChat(core, {
      agentEntry: path.join(outsideDir, "evil.ts"),
      cwd: taskCwd,
    });
    expect(outside.status).toBe(400);
    expect(errorCode(outside.json)).toBe("entry_not_allowed");

    const missing = await postChat(core, { agentEntry: "missing.ts", cwd: taskCwd });
    expect(missing.status).toBe(400);
    expect(errorCode(missing.json)).toBe("entry_not_allowed");

    const blank = await postChat(core, { cwd: taskCwd });
    expect(blank.status).toBe(201);
    fake.children.at(-1)?.finish(0);

    let symlinkCreated = false;
    try {
      await symlink(path.join(outsideDir, "evil.ts"), path.join(taskCwd, "link.ts"), "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const escaped = await postChat(core, { agentEntry: "link.ts", cwd: taskCwd });
      expect(escaped.status).toBe(400);
      expect(errorCode(escaped.json)).toBe("entry_not_allowed");
    }
    expect(fake.calls).toHaveLength(2);
  });

  it("tree kill on close: SIGKILL goes through the injectable kill fn with the child pid", async () => {
    const fake = fakeSpawner();
    const killCalls: Array<{ pid: number; signal?: string }> = [];
    const runner = fakeRunner(fake, {
      killGraceMs: 30,
      killTreeFn: (pid, signal) => {
        killCalls.push({ pid, signal });
        return true;
      },
    });
    const core = await startCore({ chatRunner: runner });
    const chatId = await createReadyChat(core, fake);
    const child = fake.children[0];
    expect(child).toBeDefined();
    if (child) child.pid = 515001;

    const closed = await rawRequest(core.port, {
      method: "DELETE",
      path: `/v1/chat/${encodeURIComponent(chatId)}`,
      headers: CORE_HEADERS,
    });
    expect(closed.status).toBe(200);

    await expect
      .poll(() => killCalls.some((c) => c.pid === 515001 && c.signal === "SIGKILL"))
      .toBe(true);
    expect(child?.signals).not.toContain("SIGKILL");
    child?.finish(0);
  });

  it("line cap: a >64 KiB stdout line is truncated with exactly one synth note", async () => {
    const fake = fakeSpawner();
    const runner = fakeRunner(fake);
    const core = await startCore({ chatRunner: runner });
    const chatId = await createReadyChat(core, fake);
    const child = fake.children[0];
    expect(child).toBeDefined();

    child?.pushStdout("x".repeat(70_000));
    await expect
      .poll(() =>
        (runner.getEvents(chatId)?.events ?? []).some(
          (e) => typeof e["text"] === "string" && (e["text"] as string).includes("64 KiB"),
        ),
      )
      .toBe(true);

    const events = runner.getEvents(chatId)?.events ?? [];
    const notes = events.filter(
      (e) => typeof e["text"] === "string" && (e["text"] as string).includes("64 KiB"),
    );
    expect(notes).toHaveLength(1);
    for (const event of events) {
      if (typeof event["text"] === "string") {
        expect((event["text"] as string).length).toBeLessThanOrEqual(4000 + 64);
      }
    }
    child?.finish(0);
  });
});
