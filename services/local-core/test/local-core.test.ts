/**
 * Local Core contract tests (ADR-0017 v1): real HTTP servers on ephemeral
 * loopback ports, a stub cloud API, and temp data/agents trees under the
 * OS temp dir. No network beyond 127.0.0.1, no sleeps, no shared state
 * between tests (each test starts its own core unless noted).
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { afterAll, describe, expect, it } from "vitest";

import { loadConfig, type LocalCoreConfig } from "../src/config.js";
import {
  DeviceIdentityError,
  ensureDeviceIdentity,
  persistDeviceId,
  publicKeySpkiBase64,
  readDeviceToken,
  signRegisterChallenge,
} from "../src/identity.js";
import { createLocalCoreServer } from "../src/server.js";
import {
  countLocalSessionFiles,
  getLocalSession,
  listLocalSessions,
  resolveSessionsDir,
} from "../src/sessions.js";
import { loadCoreToken, LocalConfigStore } from "../src/store.js";

/* ------------------------------ test harness ------------------------------ */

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
  agentsDir: string;
  agentstoreHome: string;
  sessionsDir: string;
  config: LocalCoreConfig;
  store: LocalConfigStore;
  port: number;
  coreToken: string;
}

async function startCore(
  overrides: { cloudBaseUrl?: string; agentsDirs?: string[]; sessionsDir?: string } = {},
): Promise<CoreHandle> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "as-local-core-"));
  const dataDir = path.join(rootDir, "data");
  const agentsDir = path.join(rootDir, "agents");
  await mkdir(agentsDir, { recursive: true });
  const agentstoreHome = path.join(rootDir, "agentstore-home");
  const sessionsDir = overrides.sessionsDir ?? path.join(agentstoreHome, "sessions");
  const config: LocalCoreConfig = {
    port: 0,
    cloudBaseUrl: overrides.cloudBaseUrl ?? `http://127.0.0.1:${await closedPort()}`,
    dataDir,
    agentsDirs: overrides.agentsDirs ?? [agentsDir],
    sessionsDir,
  };
  const store = new LocalConfigStore(dataDir);
  await store.load();
  const server = createLocalCoreServer(config, store);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  // The factory generated core-token.txt before listen; the harness
  // reads it back exactly like a real local caller would.
  const coreToken = loadCoreToken(dataDir);
  coreTokensByPort.set(port, coreToken);
  trackCleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true });
  });
  return { rootDir, dataDir, agentsDir, agentstoreHome, sessionsDir, config, store, port, coreToken };
}

interface RecordedCloudRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body?: string;
  deviceIdHeader?: string;
  deviceTokenHeader?: string;
}

/** Fixed D-06 device token the stub cloud issues in dedicated tests. */
const STUB_DEVICE_TOKEN = "cd".repeat(32);

/** Fixed device id the stub cloud hands back on every register (upsert echo). */
const STUB_DEVICE_ID = "12345678-1234-4234-8234-123456789abc";

interface StubCloud {
  baseUrl: string;
  port: number;
  requests: RecordedCloudRequest[];
  setAgentsResponse(status: number, body: unknown): void;
  setPolicyResponse(status: number, body: unknown): void;
  setRegisterResponse(status: number, body: unknown): void;
  registerRequests(): RecordedCloudRequest[];
}

async function startStubCloud(): Promise<StubCloud> {
  const requests: RecordedCloudRequest[] = [];
  let agentsStatus = 200;
  let agentsBody = JSON.stringify({ items: [], nextCursor: null, hasMore: false, total: 0 });
  // ADR-0020 device policy: permissive default so pre-existing pairing
  // tests keep passing; individual tests flip it via setPolicyResponse.
  let policyStatus = 200;
  let policyBody = JSON.stringify({
    workspaceId: "stub-workspace",
    killSwitchEnabled: false,
    fetchedAt: new Date().toISOString(),
    ttlSeconds: 300,
  });
  // C-2 v1 device registration: permissive default (fixed id echo,
  // mirroring the cloud upsert); tests flip it via setRegisterResponse.
  let registerStatus = 201;
  let registerBody = JSON.stringify({
    deviceId: STUB_DEVICE_ID,
    status: "active",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        ...(bodyText.length > 0 ? { body: bodyText } : {}),
        ...(typeof req.headers["x-agentstore-device-id"] === "string"
          ? { deviceIdHeader: req.headers["x-agentstore-device-id"] }
          : {}),
        ...(typeof req.headers["x-agentstore-device-token"] === "string"
          ? { deviceTokenHeader: req.headers["x-agentstore-device-token"] }
          : {}),
      });
      const pathname = (req.url ?? "").split("?")[0];
      if (pathname === "/readyz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "ok", service: "api", version: "stub" }));
        return;
      }
      if (pathname === "/v1/agents") {
        res.writeHead(agentsStatus, { "content-type": "application/json" });
        res.end(agentsBody);
        return;
      }
      if (pathname === "/v1/devices/policy") {
        res.writeHead(policyStatus, { "content-type": "application/json" });
        res.end(policyBody);
        return;
      }
      if (pathname === "/v1/devices/register") {
        res.writeHead(registerStatus, { "content-type": "application/json" });
        res.end(registerBody);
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
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    requests,
    setAgentsResponse(status: number, body: unknown): void {
      agentsStatus = status;
      agentsBody = JSON.stringify(body);
    },
    setPolicyResponse(status: number, body: unknown): void {
      policyStatus = status;
      policyBody = JSON.stringify(body);
    },
    setRegisterResponse(status: number, body: unknown): void {
      registerStatus = status;
      registerBody = JSON.stringify(body);
    },
    registerRequests(): RecordedCloudRequest[] {
      return requests.filter((r) => r.url.split("?")[0] === "/v1/devices/register");
    },
  };
}

function policyBody(killSwitchEnabled: boolean, ttlSeconds = 300): Record<string, unknown> {
  return {
    workspaceId: "stub-workspace",
    killSwitchEnabled,
    fetchedAt: new Date().toISOString(),
    ttlSeconds,
  };
}

async function statusPolicy(core: CoreHandle): Promise<Record<string, unknown>> {
  const res = await rawRequest(core.port, { path: "/v1/status" });
  expect(res.status).toBe(200);
  const policy = jsonRecord(res.json)["policy"];
  expect(policy).not.toBeNull();
  expect(typeof policy).toBe("object");
  return policy as Record<string, unknown>;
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

async function pairOk(
  core: CoreHandle,
  token: string,
  cloudBaseUrl?: string,
): Promise<RawResponse> {
  return rawRequest(core.port, {
    method: "POST",
    path: "/v1/pair",
    headers: { "x-agentstore-core": "1", "content-type": "application/json" },
    body: JSON.stringify(cloudBaseUrl !== undefined ? { token, cloudBaseUrl } : { token }),
  });
}

/* ------------------------------ session fixtures ------------------------------ */

const SESSION_ID_A = "11111111-1111-4111-8111-111111111111";
const SESSION_ID_B = "22222222-2222-4222-8222-222222222222";
const SESSION_ID_CORRUPT = "44444444-4444-4444-8444-444444444444";
const SESSION_ID_UNKNOWN = "99999999-9999-4999-8999-999999999999";

function sessionMetaLine(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: "meta",
    id,
    title: "",
    agentEntry: "agent.ts",
    projectPath: "/work/project-a",
    mode: "ask",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function sessionMessageLine(
  n: number,
  role: string,
  body: string,
): Record<string, unknown> {
  return {
    kind: "message",
    id: `msg-${n}`,
    role,
    body,
    runId: null,
    ts: "2026-01-01T00:00:01.000Z",
  };
}

async function writeSessionFile(
  core: CoreHandle,
  id: string,
  lines: unknown[],
): Promise<void> {
  await mkdir(core.sessionsDir, { recursive: true });
  const text = `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`;
  await writeFile(path.join(core.sessionsDir, `${id}.jsonl`), text, "utf8");
}

/* ------------------------------ config ------------------------------ */

describe("loadConfig", () => {
  it("defaults port, cloud URL, and agents dir", () => {
    const config = loadConfig({});
    expect(config.port).toBe(4317);
    expect(config.cloudBaseUrl).toBe("http://127.0.0.1:8080");
    expect(config.agentsDirs).toEqual([path.resolve("./agents")]);
    if (process.platform === "win32") {
      expect(config.dataDir).toBe(path.join(homedir(), "AppData", "Local", "AgentStore", "local-core"));
    } else {
      expect(config.dataDir).toBe(path.join(homedir(), ".local", "share", "agentstore-local-core"));
    }
  });

  it("strips trailing slashes and splits agents dirs on the platform delimiter", () => {
    const config = loadConfig({
      LOCAL_CORE_PORT: "4321",
      LOCAL_CORE_CLOUD_URL: "http://127.0.0.1:9999///",
      LOCAL_CORE_DATA_DIR: "some-data-dir",
      LOCAL_CORE_AGENTS_DIRS: ["one", "two"].join(path.delimiter),
    });
    expect(config.port).toBe(4321);
    expect(config.cloudBaseUrl).toBe("http://127.0.0.1:9999");
    expect(config.dataDir).toBe(path.resolve("some-data-dir"));
    expect(config.agentsDirs).toEqual([path.resolve("one"), path.resolve("two")]);
  });

  it("rejects out-of-range and non-numeric ports", () => {
    for (const bad of ["0", "65536", "abc", "43x", "-1"]) {
      expect(() => loadConfig({ LOCAL_CORE_PORT: bad }), bad).toThrow(/LOCAL_CORE_PORT/);
    }
  });

  it("rejects cloud URLs with credentials or a non-http protocol", () => {
    expect(() => loadConfig({ LOCAL_CORE_CLOUD_URL: "http://user:pass@127.0.0.1:8080" })).toThrow();
    expect(() => loadConfig({ LOCAL_CORE_CLOUD_URL: "ftp://127.0.0.1:8080" })).toThrow();
    expect(() => loadConfig({ LOCAL_CORE_CLOUD_URL: "not a url" })).toThrow();
  });

  it("cloud URL: https anywhere, plain http loopback only (D-10)", () => {
    expect(loadConfig({ LOCAL_CORE_CLOUD_URL: "https://api.example.com" }).cloudBaseUrl).toBe(
      "https://api.example.com",
    );
    expect(loadConfig({ LOCAL_CORE_CLOUD_URL: "http://localhost:8080" }).cloudBaseUrl).toBe(
      "http://localhost:8080",
    );
    expect(loadConfig({ LOCAL_CORE_CLOUD_URL: "http://127.0.0.1:8080" }).cloudBaseUrl).toBe(
      "http://127.0.0.1:8080",
    );
    expect(loadConfig({ LOCAL_CORE_CLOUD_URL: "http://[::1]:8080" }).cloudBaseUrl).toBe(
      "http://[::1]:8080",
    );
    for (const bad of [
      "http://example.com",
      "http://api.example.com",
      "http://192.168.1.5:8080",
      "http://127.0.0.2:8080",
    ]) {
      expect(() => loadConfig({ LOCAL_CORE_CLOUD_URL: bad }), bad).toThrow(/https|loopback/);
    }
  });

  it("allowUnpairedTasks parses LOCAL_CORE_ALLOW_UNPAIRED_TASKS=1 only", () => {
    expect(loadConfig({}).allowUnpairedTasks).toBe(false);
    expect(loadConfig({ LOCAL_CORE_ALLOW_UNPAIRED_TASKS: "1" }).allowUnpairedTasks).toBe(true);
    expect(loadConfig({ LOCAL_CORE_ALLOW_UNPAIRED_TASKS: "true" }).allowUnpairedTasks).toBe(false);
    expect(loadConfig({ LOCAL_CORE_ALLOW_UNPAIRED_TASKS: "0" }).allowUnpairedTasks).toBe(false);
  });
});

/* ------------------------------ store ------------------------------ */

describe("LocalConfigStore", () => {
  it("persists a pairing and reloads it in a fresh store", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "as-local-core-store-"));
    trackCleanup(async () => {
      await rm(rootDir, { recursive: true, force: true });
    });
    const dataDir = path.join(rootDir, "data");
    const first = new LocalConfigStore(dataDir);
    await first.load();
    expect(first.isPaired()).toBe(false);
    await first.pair("reload-token-1", "http://127.0.0.1:9999");

    const onDisk = JSON.parse(await readFile(path.join(dataDir, "config.json"), "utf8")) as Record<string, unknown>;
    expect(onDisk["token"]).toBe("reload-token-1");
    expect(onDisk["cloudBaseUrl"]).toBe("http://127.0.0.1:9999");

    const second = new LocalConfigStore(dataDir);
    await second.load();
    expect(second.isPaired()).toBe(true);
    expect(second.getToken()).toBe("reload-token-1");
    expect(second.getStoredCloudBaseUrl()).toBe("http://127.0.0.1:9999");
  });

  it("loadCoreToken generates 64-hex once, reuses it, and differs per data dir", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "as-core-token-"));
    trackCleanup(async () => {
      await rm(rootDir, { recursive: true, force: true });
    });
    const dataDir = path.join(rootDir, "data");
    const first = loadCoreToken(dataDir);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect((await readFile(path.join(dataDir, "core-token.txt"), "utf8")).trim()).toBe(first);
    expect(loadCoreToken(dataDir)).toBe(first);

    const otherDir = path.join(rootDir, "other");
    const other = loadCoreToken(otherDir);
    expect(other).toMatch(/^[0-9a-f]{64}$/);
    expect(other).not.toBe(first);
  });

  it("treats a corrupt config file as unpaired instead of throwing", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "as-local-core-corrupt-"));
    trackCleanup(async () => {
      await rm(rootDir, { recursive: true, force: true });
    });
    const dataDir = path.join(rootDir, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, "config.json"), "{not json", "utf8");
    const store = new LocalConfigStore(dataDir);
    await store.load();
    expect(store.isPaired()).toBe(false);
    expect(store.getToken()).toBeUndefined();
  });
});

/* ------------------------------ HTTP contract ------------------------------ */

describe("Local Core HTTP contract", () => {
  it("GET /v1/health returns the frozen health shape", async () => {
    const core = await startCore();
    const res = await rawRequest(core.port, { path: "/v1/health" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = jsonRecord(res.json);
    expect(body["status"]).toBe("ok");
    expect(body["service"]).toBe("local-core");
    expect(typeof body["version"]).toBe("string");
    expect(typeof body["uptimeMs"]).toBe("number");
    expect(body["uptimeMs"] as number).toBeGreaterThanOrEqual(0);
  });

  it("GET /v1/status reports unpaired without any token field", async () => {
    const core = await startCore();
    const res = await rawRequest(core.port, { path: "/v1/status" });
    expect(res.status).toBe(200);
    const body = jsonRecord(res.json);
    expect(body["paired"]).toBe(false);
    expect(body["cloudBaseUrl"]).toBe(core.config.cloudBaseUrl);
    expect(body["cloudReachable"]).toBe(false);
    expect(body["localAgents"]).toBe(0);
    expect(body).not.toHaveProperty("token");
    expect(res.text).not.toContain("token");
  });

  it("POST /v1/pair without the core header is 403 core_header_required", async () => {
    const core = await startCore();
    const res = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/pair",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "some-token" }),
    });
    expect(res.status).toBe(403);
    expect(errorCode(res.json)).toBe("core_header_required");
    expect(core.store.isPaired()).toBe(false);
  });

  it("POST /v1/pair with a non-JSON content type is 403 core_header_required", async () => {
    const core = await startCore();
    const res = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/pair",
      headers: { "x-agentstore-core": "1", "content-type": "text/plain" },
      body: JSON.stringify({ token: "some-token" }),
    });
    expect(res.status).toBe(403);
    expect(errorCode(res.json)).toBe("core_header_required");
    expect(core.store.isPaired()).toBe(false);
  });

  it("a bad Host header is 403 forbidden_host on pair and on the shell", async () => {
    const core = await startCore();
    const pairRes = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/pair",
      headers: {
        host: "evil.example:4317",
        "x-agentstore-core": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: "some-token" }),
    });
    expect(pairRes.status).toBe(403);
    expect(errorCode(pairRes.json)).toBe("forbidden_host");

    const shellRes = await rawRequest(core.port, {
      path: "/",
      headers: { host: "evil.example" },
    });
    expect(shellRes.status).toBe(403);
    expect(errorCode(shellRes.json)).toBe("forbidden_host");
  });

  it("POST /v1/pair validates token and cloudBaseUrl", async () => {
    const core = await startCore();
    const headers = { "x-agentstore-core": "1", "content-type": "application/json" };
    const cases: unknown[] = [
      { token: "" },
      { token: "   " },
      { token: 42 },
      { token: "x".repeat(513) },
      {},
      { token: "ok-token", cloudBaseUrl: "http://user:pass@127.0.0.1:8080" },
      { token: "ok-token", cloudBaseUrl: "http://example.com" },
      { token: "ok-token", cloudBaseUrl: "ftp://127.0.0.1:8080" },
      { token: "ok-token", cloudBaseUrl: 8080 },
    ];
    for (const payload of cases) {
      const res = await rawRequest(core.port, {
        method: "POST",
        path: "/v1/pair",
        headers,
        body: JSON.stringify(payload),
      });
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(errorCode(res.json)).toBe("validation_error");
    }
    const malformed = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/pair",
      headers,
      body: "{not-json",
    });
    expect(malformed.status).toBe(400);
    expect(errorCode(malformed.json)).toBe("validation_error");
    expect(core.store.isPaired()).toBe(false);
  });

  it("pairing succeeds, status shows paired, and the token never appears in any read API", async () => {
    const stub = await startStubCloud();
    const core = await startCore();
    const secret = "sentinel-token-must-never-leak";
    const pairRes = await pairOk(core, secret, `${stub.baseUrl}/`);
    expect(pairRes.status).toBe(200);
    expect(jsonRecord(pairRes.json)).toEqual({ paired: true, cloudBaseUrl: stub.baseUrl });
    expect(pairRes.text).not.toContain(secret);

    const statusRes = await rawRequest(core.port, { path: "/v1/status" });
    const status = jsonRecord(statusRes.json);
    expect(status["paired"]).toBe(true);
    expect(status["cloudBaseUrl"]).toBe(stub.baseUrl);
    expect(status["cloudReachable"]).toBe(true);
    expect(statusRes.text).not.toContain(secret);
    expect(status).not.toHaveProperty("token");

    const healthRes = await rawRequest(core.port, { path: "/v1/health" });
    expect(healthRes.text).not.toContain(secret);

    const onDisk = JSON.parse(
      await readFile(path.join(core.dataDir, "config.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(onDisk["token"]).toBe(secret);
  });

  it("GET /v1/agents while unpaired is 409 not_paired (fresh server)", async () => {
    const core = await startCore();
    const res = await rawRequest(core.port, { path: "/v1/agents" });
    expect(res.status).toBe(409);
    expect(errorCode(res.json)).toBe("not_paired");
  });

  it("GET /v1/agents proxies the query string and Bearer token to the cloud", async () => {
    const stub = await startStubCloud();
    const catalogBody = {
      items: [{ slug: "alpha", name: "Alpha" }],
      nextCursor: null,
      hasMore: false,
      total: 1,
    };
    stub.setAgentsResponse(200, catalogBody);
    const core = await startCore();
    const pairRes = await pairOk(core, "proxy-token-123", stub.baseUrl);
    expect(pairRes.status).toBe(200);

    const res = await rawRequest(core.port, { path: "/v1/agents?q=alpha&limit=5" });
    expect(res.status).toBe(200);
    expect(res.json).toEqual(catalogBody);
    const proxied = stub.requests.find((r) => r.url.startsWith("/v1/agents"));
    expect(proxied).toBeDefined();
    expect(proxied?.url).toBe("/v1/agents?q=alpha&limit=5");
    expect(proxied?.authorization).toBe("Bearer proxy-token-123");
    expect(res.text).not.toContain("proxy-token-123");
  });

  it("GET /v1/agents passes through upstream error status and body", async () => {
    const stub = await startStubCloud();
    stub.setAgentsResponse(401, { error: { code: "unauthorized", message: "Nope." } });
    const core = await startCore();
    await pairOk(core, "proxy-token-401", stub.baseUrl);
    const res = await rawRequest(core.port, { path: "/v1/agents" });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: { code: "unauthorized", message: "Nope." } });
  });

  it("GET /v1/agents with the cloud down is 502 cloud_unreachable", async () => {
    const core = await startCore();
    const pairRes = await pairOk(core, "down-cloud-token");
    expect(pairRes.status).toBe(200);
    const res = await rawRequest(core.port, { path: "/v1/agents" });
    expect(res.status).toBe(502);
    expect(errorCode(res.json)).toBe("cloud_unreachable");
  });

  it("GET /v1/local-agents lists projects depth<=2, skips hidden/vendor/symlinked dirs", async () => {
    const core = await startCore();
    const agents = core.agentsDir;
    const write = async (rel: string, content: string): Promise<void> => {
      const full = path.join(agents, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, "utf8");
    };
    await write("alpha/manifest.json", "{}");
    await write("beta/agentstore.toml", "name = \"beta\"\n");
    await write("gamma/notes.txt", "not a project");
    await write(".hidden/manifest.json", "{}");
    await write("node_modules/pkg/manifest.json", "{}");
    await write("group/nested/manifest.json", "{}");
    await write("group/nested/inner/manifest.json", "{}");

    let symlinkCreated = false;
    try {
      const target = path.join(core.rootDir, "outside-target");
      await mkdir(target, { recursive: true });
      await writeFile(path.join(target, "manifest.json"), "{}", "utf8");
      await symlink(target, path.join(agents, "linked"), "junction");
      symlinkCreated = true;
    } catch {
      // Symlink creation can require privilege on Windows; the skip
      // assertion below is then not applicable and the lstat path is
      // still exercised by the other cases.
      symlinkCreated = false;
    }

    const res = await rawRequest(core.port, { path: "/v1/local-agents" });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.json)).toBe(true);
    const projects = res.json as Array<Record<string, unknown>>;
    expect(projects.map((p) => p["name"])).toEqual(["alpha", "beta", "nested"]);
    expect(projects[0]).toEqual({
      name: "alpha",
      path: path.join(agents, "alpha"),
      hasManifest: true,
    });
    expect(projects[1]).toEqual({
      name: "beta",
      path: path.join(agents, "beta"),
      hasManifest: false,
    });
    expect(projects[2]).toEqual({
      name: "nested",
      path: path.join(agents, "group", "nested"),
      hasManifest: true,
    });
    if (symlinkCreated) {
      expect(projects.map((p) => p["name"])).not.toContain("linked");
    }

    const statusRes = await rawRequest(core.port, { path: "/v1/status" });
    expect(jsonRecord(statusRes.json)["localAgents"]).toBe(3);
  });

  it("a JSON body over 64 KiB is 413 payload_too_large", async () => {
    const core = await startCore();
    const res = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/pair",
      headers: { "x-agentstore-core": "1", "content-type": "application/json" },
      body: JSON.stringify({ token: "x".repeat(70_000) }),
    });
    expect(res.status).toBe(413);
    expect(errorCode(res.json)).toBe("payload_too_large");
    expect(core.store.isPaired()).toBe(false);
  });

  it("an unknown route is 404 not_found and emits no CORS headers", async () => {
    const core = await startCore();
    const res = await rawRequest(core.port, { path: "/nope" });
    expect(res.status).toBe(404);
    expect(errorCode(res.json)).toBe("not_found");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("the shell serves CSP + honest copy, and /app.js carries the core header logic", async () => {
    const core = await startCore();
    const shell = await rawRequest(core.port, { path: "/" });
    expect(shell.status).toBe(200);
    expect(shell.headers["content-type"]).toContain("text/html");
    expect(shell.headers["content-security-policy"]).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
    );
    expect(shell.headers["x-content-type-options"]).toBe("nosniff");
    // Copy updated for the tabbed shell: chats/tasks now also run on
    // this device through the CLI harness, so the v1 "execution runs in
    // the cloud sandbox" sentence would be false as written.
    expect(shell.text).toContain(
      "Local Core companion — cloud agents run in the cloud sandbox; chats and tasks run on this device through the agentstore harness.",
    );
    expect(shell.text).toContain('<script src="/app.js"');
    expect(shell.text).not.toContain("<script>");
    expect(shell.text).toContain("agentstore local pair --token-env AGENTSTORE_TOKEN");

    const js = await rawRequest(core.port, { path: "/app.js" });
    expect(js.status).toBe(200);
    expect(js.headers["content-type"]).toContain("javascript");
    expect(js.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(js.text).toContain("x-agentstore-core");
    // Core-token acquisition (D-01): bridge -> sessionStorage -> prompt.
    expect(js.text).toContain("x-agentstore-core-token");
    expect(js.text).toContain("agentstoreDesktop");
    expect(js.text).toContain("getCoreToken");
    expect(js.text).toContain("sessionStorage");
    expect(js.text).toContain("agentstore-core-token");
    expect(js.text).toContain("core_token_required");
    expect(js.text).toContain("ReadableStream");
    expect(js.text).not.toContain("new EventSource");
    expect(shell.text).toContain('id="core-token-panel"');
    expect(shell.text).toContain('id="core-token-input"');
    expect(shell.text).toContain("agentstore local token");
    expect(shell.text).toContain("It never leaves this machine.");
    expect(js.text).not.toContain(core.coreToken);
    expect(shell.text).not.toContain(core.coreToken);
    expect(js.text).toContain("/v1/status");
    expect(js.text).toContain("/v1/agents");
    expect(js.text).toContain("/v1/local-agents");
    // Tabbed Codex-like shell: Chat / Threads / Agents / Tasks / Settings
    // tabs, the chat composer, and the desktop menu-action listener.
    for (const tab of ["chat", "threads", "agents", "tasks", "settings"]) {
      expect(shell.text).toContain(`data-tab="${tab}"`);
      expect(shell.text).toContain(`id="tab-${tab}"`);
    }
    expect(shell.text).toContain('id="chat-new"');
    expect(shell.text).toContain('id="chat-input"');
    expect(shell.text).toContain('id="chat-send"');
    expect(shell.text).toContain('id="chat-agent-select"');
    expect(shell.text).toContain("AgentStore Desktop");
    expect(js.text).toContain("/v1/chat");
    expect(js.text).toContain("Resume in chat");
    expect(js.text).toContain("agentstore-desktop");
    expect(js.text).toContain("Steer (stop + send)");
    expect(js.text).not.toContain("innerHTML");

    const css = await rawRequest(core.port, { path: "/app.css" });
    expect(css.status).toBe(200);
    expect(css.headers["content-type"]).toContain("text/css");
    expect(css.text).toContain(".panel");
  });

  /* ---------------- device policy gate (ADR-0020) ---------------- */

  it("policy kill switch: POST /v1/pair is 403 kill_switch_active and the token is NOT stored", async () => {
    const stub = await startStubCloud();
    stub.setPolicyResponse(200, policyBody(true));
    const core = await startCore();
    const pairRes = await pairOk(core, "killed-workspace-token", stub.baseUrl);
    expect(pairRes.status).toBe(403);
    expect(errorCode(pairRes.json)).toBe("kill_switch_active");
    expect(core.store.isPaired()).toBe(false);

    const statusRes = await rawRequest(core.port, { path: "/v1/status" });
    expect(jsonRecord(statusRes.json)["paired"]).toBe(false);
  });

  it("policy kill switch after pairing: GET /v1/agents is 403 and status shows kill_switch", async () => {
    const stub = await startStubCloud();
    const core = await startCore();
    const pairRes = await pairOk(core, "flip-to-kill-token", stub.baseUrl);
    expect(pairRes.status).toBe(200);

    stub.setPolicyResponse(200, policyBody(true));
    const res = await rawRequest(core.port, { path: "/v1/agents" });
    expect(res.status).toBe(403);
    expect(errorCode(res.json)).toBe("kill_switch_active");

    const policy = await statusPolicy(core);
    expect(policy["state"]).toBe("kill_switch");
    expect(typeof policy["fetchedAt"]).toBe("string");
    expect(typeof policy["expiresAt"]).toBe("string");
  });

  it("policy endpoint HTTP failure at pair time: 503 policy_expired, token NOT stored", async () => {
    const stub = await startStubCloud();
    stub.setPolicyResponse(401, { error: { code: "unauthorized", message: "Sign in required." } });
    const core = await startCore();
    const pairRes = await pairOk(core, "bad-token-401", stub.baseUrl);
    expect(pairRes.status).toBe(503);
    expect(errorCode(pairRes.json)).toBe("policy_expired");
    expect(core.store.isPaired()).toBe(false);
  });

  it("ttl=0 policy: first agents call proxies, second (policy now failing) is 503 policy_expired", async () => {
    const stub = await startStubCloud();
    stub.setPolicyResponse(200, policyBody(false, 0));
    stub.setAgentsResponse(200, { items: [], nextCursor: null, hasMore: false, total: 0 });
    const core = await startCore();
    expect((await pairOk(core, "ttl-zero-token", stub.baseUrl)).status).toBe(200);

    const first = await rawRequest(core.port, { path: "/v1/agents" });
    expect(first.status).toBe(200);

    // Cache is already expired (ttl 0); a failing policy fetch can no
    // longer fall back to it, so the gate fails closed.
    stub.setPolicyResponse(500, { error: { code: "server_error", message: "boom" } });
    const second = await rawRequest(core.port, { path: "/v1/agents" });
    expect(second.status).toBe(503);
    expect(errorCode(second.json)).toBe("policy_expired");

    const policy = await statusPolicy(core);
    expect(policy["state"]).toBe("expired");
  });

  it("policy fetch failure with a fresh cache still proxies (cached ok state)", async () => {
    const stub = await startStubCloud();
    stub.setAgentsResponse(200, { items: [{ slug: "alpha" }], nextCursor: null, hasMore: false, total: 1 });
    const core = await startCore();
    expect((await pairOk(core, "fresh-cache-token", stub.baseUrl)).status).toBe(200);

    stub.setPolicyResponse(500, { error: { code: "server_error", message: "boom" } });
    const res = await rawRequest(core.port, { path: "/v1/agents" });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ total: 1 });

    const policy = await statusPolicy(core);
    expect(policy["state"]).toBe("ok");
  });

  it("status policy: unknown while unpaired, ok with timestamps after a healthy pairing", async () => {
    const stub = await startStubCloud();
    const core = await startCore();

    const before = await statusPolicy(core);
    expect(before).toEqual({ state: "unknown", fetchedAt: null, expiresAt: null });

    expect((await pairOk(core, "status-policy-token", stub.baseUrl)).status).toBe(200);
    const after = await statusPolicy(core);
    expect(after["state"]).toBe("ok");
    const fetchedAt = Date.parse(after["fetchedAt"] as string);
    const expiresAt = Date.parse(after["expiresAt"] as string);
    expect(Number.isNaN(fetchedAt)).toBe(false);
    expect(Number.isNaN(expiresAt)).toBe(false);
    expect(expiresAt).toBeGreaterThan(fetchedAt);
  });

  /* ---------------- per-install core token gate (D-01/D-09) ---------------- */

  it("core token gate: health + shell open, status/sessions/pair gated, token never returned", async () => {
    const core = await startCore();
    await writeSessionFile(core, SESSION_ID_A, [sessionMetaLine(SESSION_ID_A)]);

    const health = await rawRequest(core.port, { path: "/v1/health", coreToken: null });
    expect(health.status).toBe(200);
    expect(health.text).not.toContain(core.coreToken);

    for (const path of ["/v1/status", "/v1/sessions", `/v1/sessions/${SESSION_ID_A}`, "/v1/nope"]) {
      const missing = await rawRequest(core.port, { path, coreToken: null });
      expect(missing.status, path).toBe(401);
      expect(errorCode(missing.json)).toBe("core_token_required");

      const wrong = await rawRequest(core.port, { path, coreToken: "0".repeat(64) });
      expect(wrong.status, path).toBe(403);
      expect(errorCode(wrong.json)).toBe("core_token_invalid");
    }

    const ok = await rawRequest(core.port, { path: "/v1/status" });
    expect(ok.status).toBe(200);
    expect(jsonRecord(ok.json)["unpairedTasksAllowed"]).toBe(false);
    expect(ok.text).not.toContain(core.coreToken);

    // Mutations: core header is checked first, then the token gate.
    const pairHeaders = { "x-agentstore-core": "1", "content-type": "application/json" };
    const pairMissing = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/pair",
      headers: pairHeaders,
      coreToken: null,
      body: JSON.stringify({ token: "some-token" }),
    });
    expect(pairMissing.status).toBe(401);
    expect(errorCode(pairMissing.json)).toBe("core_token_required");
    expect(core.store.isPaired()).toBe(false);

    const pairWrong = await rawRequest(core.port, {
      method: "POST",
      path: "/v1/pair",
      headers: pairHeaders,
      coreToken: "f".repeat(64),
      body: JSON.stringify({ token: "some-token" }),
    });
    expect(pairWrong.status).toBe(403);
    expect(errorCode(pairWrong.json)).toBe("core_token_invalid");
    expect(core.store.isPaired()).toBe(false);

    // Shell assets stay open without a token (the token is never in them).
    for (const path of ["/", "/app.js", "/app.css"]) {
      const res = await rawRequest(core.port, { path, coreToken: null });
      expect(res.status, path).toBe(200);
      expect(res.text).not.toContain(core.coreToken);
    }
  });

  it("health CORS: loopback origins echoed, evil origins and non-health routes get none", async () => {
    const core = await startCore();

    for (const origin of ["http://localhost:4317", "http://127.0.0.1:9999", "http://localhost"]) {
      const res = await rawRequest(core.port, {
        path: "/v1/health",
        coreToken: null,
        headers: { origin },
      });
      expect(res.status, origin).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe(origin);
      expect(res.headers["vary"]).toBe("Origin");
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    }

    const evil = await rawRequest(core.port, {
      path: "/v1/health",
      coreToken: null,
      headers: { origin: "https://evil.example" },
    });
    expect(evil.status).toBe(200);
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();

    const preflight = await rawRequest(core.port, {
      method: "OPTIONS",
      path: "/v1/health",
      coreToken: null,
      headers: { origin: "http://127.0.0.1:4317" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:4317");

    const status = await rawRequest(core.port, {
      path: "/v1/status",
      headers: { origin: "http://127.0.0.1:4317" },
    });
    expect(status.status).toBe(200);
    expect(status.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

/* ------------------------------ local sessions (threads view) ------------------------------ */

describe("local sessions (threads view)", () => {
  it("GET /v1/sessions folds meta-updates, sorts by updatedAt desc, counts messages, honors limit", async () => {
    const core = await startCore();
    await writeSessionFile(core, SESSION_ID_A, [
      sessionMetaLine(SESSION_ID_A, { title: "Original title" }),
      sessionMessageLine(1, "user", "first"),
      sessionMessageLine(2, "assistant", "second"),
      { kind: "meta-update", title: "Renamed thread", ts: "2026-01-02T00:00:00.000Z" },
    ]);
    await writeSessionFile(core, SESSION_ID_B, [
      sessionMetaLine(SESSION_ID_B, {
        title: "Newer thread",
        projectPath: "/work/project-b",
        createdAt: "2026-01-03T00:00:00.000Z",
        updatedAt: "2026-01-03T00:00:00.000Z",
      }),
      sessionMessageLine(3, "user", "only"),
    ]);

    const res = await rawRequest(core.port, { path: "/v1/sessions" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = jsonRecord(res.json);
    expect(body["total"]).toBe(2);
    expect(body["skipped"]).toBe(0);
    const sessions = body["sessions"] as Array<Record<string, unknown>>;
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({
      id: SESSION_ID_B,
      title: "Newer thread",
      projectPath: "/work/project-b",
      status: "active",
      updatedAt: "2026-01-03T00:00:00.000Z",
      messageCount: 1,
    });
    expect(sessions[1]).toMatchObject({
      id: SESSION_ID_A,
      title: "Renamed thread",
      updatedAt: "2026-01-02T00:00:00.000Z",
      messageCount: 2,
    });

    const limited = await rawRequest(core.port, { path: "/v1/sessions?limit=1" });
    expect(limited.status).toBe(200);
    const limitedBody = jsonRecord(limited.json);
    expect(limitedBody["total"]).toBe(2);
    const limitedSessions = limitedBody["sessions"] as Array<Record<string, unknown>>;
    expect(limitedSessions).toHaveLength(1);
    expect(limitedSessions[0]?.["id"]).toBe(SESSION_ID_B);
  });

  it("listLocalSessions skips corrupt files and returns empty for a missing dir", async () => {
    const core = await startCore();
    expect(await listLocalSessions(core.sessionsDir)).toEqual({
      sessions: [],
      total: 0,
      skipped: 0,
    });

    await writeSessionFile(core, SESSION_ID_CORRUPT, ["{not json", "also not json"]);
    expect(await listLocalSessions(core.sessionsDir)).toEqual({
      sessions: [],
      total: 0,
      skipped: 1,
    });
    // The corrupt file is still a file for the cheap status count.
    expect(await countLocalSessionFiles(core.sessionsDir)).toBe(1);
  });

  it("GET /v1/sessions/:id returns folded messages with long bodies cut at 4000 chars", async () => {
    const core = await startCore();
    await writeSessionFile(core, SESSION_ID_A, [
      sessionMetaLine(SESSION_ID_A, { title: "Detail thread" }),
      sessionMessageLine(1, "user", "short"),
      sessionMessageLine(2, "assistant", "x".repeat(5000)),
      sessionMessageLine(3, "system", "a note"),
      { kind: "meta-update", status: "archived", ts: "2026-01-04T00:00:00.000Z" },
    ]);

    const res = await rawRequest(core.port, { path: `/v1/sessions/${SESSION_ID_A}` });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = jsonRecord(res.json);
    expect(body).toMatchObject({
      id: SESSION_ID_A,
      title: "Detail thread",
      status: "archived",
      updatedAt: "2026-01-04T00:00:00.000Z",
      truncated: true,
    });
    const messages = body["messages"] as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(3);
    expect(messages.map((m) => m["role"])).toEqual(["user", "assistant", "system"]);
    expect(messages[0]?.["body"]).toBe("short");
    expect(messages[0]?.["truncated"]).toBe(false);
    expect(messages[1]?.["body"]).toBe("x".repeat(4000));
    expect((messages[1]?.["body"] as string).length).toBe(4000);
    expect(messages[1]?.["truncated"]).toBe(true);
    expect(messages[2]?.["body"]).toBe("a note");
  });

  it("GET /v1/sessions/:id caps messages at 200 and flags truncation beyond the cap", async () => {
    const core = await startCore();
    const lines: unknown[] = [sessionMetaLine(SESSION_ID_A, { title: "Long thread" })];
    for (let i = 0; i < 205; i += 1) {
      lines.push(sessionMessageLine(i, "user", `message ${i}`));
    }
    await writeSessionFile(core, SESSION_ID_A, lines);

    const res = await rawRequest(core.port, { path: `/v1/sessions/${SESSION_ID_A}` });
    expect(res.status).toBe(200);
    const body = jsonRecord(res.json);
    expect(body["truncated"]).toBe(true);
    const messages = body["messages"] as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(200);
    expect(messages[0]?.["body"]).toBe("message 0");
    expect(messages[199]?.["body"]).toBe("message 199");
  });

  it("GET /v1/sessions/:id is 404 session_not_found for bad and unknown ids", async () => {
    const core = await startCore();
    await writeSessionFile(core, SESSION_ID_A, [sessionMetaLine(SESSION_ID_A)]);

    const badId = await rawRequest(core.port, { path: "/v1/sessions/not-a-uuid" });
    expect(badId.status).toBe(404);
    expect(errorCode(badId.json)).toBe("session_not_found");

    const traversal = await rawRequest(core.port, { path: "/v1/sessions/%2e%2e%2fetc" });
    expect(traversal.status).toBe(404);
    expect(errorCode(traversal.json)).toBe("session_not_found");

    // A literal ../ segment is normalized away by URL parsing before
    // routing; either way the response is 404 and nothing is read.
    const literalTraversal = await rawRequest(core.port, { path: "/v1/sessions/../etc" });
    expect(literalTraversal.status).toBe(404);

    const unknown = await rawRequest(core.port, { path: `/v1/sessions/${SESSION_ID_UNKNOWN}` });
    expect(unknown.status).toBe(404);
    expect(errorCode(unknown.json)).toBe("session_not_found");
  });

  it("GET /v1/status sessions.count counts .jsonl files without needing valid bodies", async () => {
    const core = await startCore();
    const before = await rawRequest(core.port, { path: "/v1/status" });
    expect(before.status).toBe(200);
    expect(jsonRecord(before.json)["sessions"]).toEqual({ count: 0 });

    await writeSessionFile(core, SESSION_ID_A, [sessionMetaLine(SESSION_ID_A)]);
    await writeSessionFile(core, SESSION_ID_CORRUPT, ["{corrupt"]);
    await writeSessionFile(core, SESSION_ID_B, [sessionMetaLine(SESSION_ID_B)]);

    const after = await rawRequest(core.port, { path: "/v1/status" });
    expect(after.status).toBe(200);
    expect(jsonRecord(after.json)["sessions"]).toEqual({ count: 3 });
  });

  it("resolveSessionsDir honors AGENTSTORE_HOME and defaults to ~/.agentstore/sessions", async () => {
    const core = await startCore();
    const envHome = path.join(core.rootDir, "custom-home");
    expect(resolveSessionsDir({ AGENTSTORE_HOME: envHome })).toBe(
      path.join(path.resolve(envHome), "sessions"),
    );
    expect(resolveSessionsDir({})).toBe(path.join(homedir(), ".agentstore", "sessions"));
    expect(loadConfig({ AGENTSTORE_HOME: envHome }).sessionsDir).toBe(
      path.join(path.resolve(envHome), "sessions"),
    );

    // Direct reader guards: traversal-shaped and missing ids are null.
    expect(await getLocalSession(core.sessionsDir, "../etc")).toBeNull();
    expect(await getLocalSession(core.sessionsDir, SESSION_ID_UNKNOWN)).toBeNull();
  });

  it("shell contains the Threads section and app.js loads sessions and transcripts", async () => {
    const core = await startCore();
    const shell = await rawRequest(core.port, { path: "/" });
    expect(shell.status).toBe(200);
    expect(shell.text).toContain("Threads on this device");
    expect(shell.text).toContain('id="sessions-list"');
    expect(shell.text).toContain('id="session-transcript"');

    const js = await rawRequest(core.port, { path: "/app.js" });
    expect(js.status).toBe(200);
    expect(js.text).toContain("/v1/sessions");
    expect(js.text).toContain("/v1/sessions/");
    expect(js.text).toContain(
      "No saved sessions yet. Run `agentstore` in a project folder and your threads will appear here.",
    );
  });
});

describe("journal read (Changes panel)", () => {
  const RUN_ID = "11111111-2222-4333-8444-555555555555";

  it("GET /v1/journal/:runId returns after.json changes; bad/missing ids are 404 journal_not_found", async () => {
    const core = await startCore();
    const journalDir = path.join(path.dirname(core.sessionsDir), "journal", RUN_ID);
    await mkdir(journalDir, { recursive: true });
    await writeFile(
      path.join(journalDir, "after.json"),
      JSON.stringify({
        runId: RUN_ID,
        ts: "2026-12-12T00:00:00.000Z",
        changes: [{ path: "a.txt", kind: "modified", beforeSize: 3, afterSize: 5 }],
        protectedTouched: 1,
      }),
      "utf8",
    );

    const res = await rawRequest(core.port, { path: `/v1/journal/${RUN_ID}` });
    expect(res.status).toBe(200);
    const body = jsonRecord(res.json);
    expect(body["runId"]).toBe(RUN_ID);
    expect(body["protectedTouched"]).toBe(1);
    expect(Array.isArray(body["changes"])).toBe(true);
    expect(body["changes"]).toEqual([{ path: "a.txt", kind: "modified", beforeSize: 3, afterSize: 5 }]);

    const missing = await rawRequest(core.port, { path: "/v1/journal/99999999-9999-4999-8999-999999999999" });
    expect(missing.status).toBe(404);
    expect(missing.text).toContain("journal_not_found");

    const bad = await rawRequest(core.port, { path: "/v1/journal/not-a-uuid" });
    expect(bad.status).toBe(404);
    expect(bad.text).toContain("journal_not_found");
  });
});

/* ------------------------------ device identity + registration (C-2 v1) ------------------------------ */

async function statusDevice(core: CoreHandle): Promise<Record<string, unknown>> {
  const res = await rawRequest(core.port, { path: "/v1/status" });
  expect(res.status).toBe(200);
  const device = jsonRecord(res.json)["device"];
  expect(device).not.toBeNull();
  expect(typeof device).toBe("object");
  return device as Record<string, unknown>;
}

describe("device identity (C-2 v1)", () => {
  it("ensureDeviceIdentity generates once and reuses the same fingerprint across calls", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "as-device-identity-"));
    trackCleanup(async () => {
      await rm(rootDir, { recursive: true, force: true });
    });
    const dataDir = path.join(rootDir, "data");

    const first = await ensureDeviceIdentity(dataDir);
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(first.deviceId).toBeUndefined();

    const keyPem = await readFile(path.join(dataDir, "device-key.pem"), "utf8");
    expect(keyPem).toContain("BEGIN PRIVATE KEY");
    const identityOnDisk = JSON.parse(
      await readFile(path.join(dataDir, "device.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(identityOnDisk["fingerprint"]).toBe(first.fingerprint);

    // Second boot on the same dir: key file reused, fingerprint stable.
    const second = await ensureDeviceIdentity(dataDir);
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(await readFile(path.join(dataDir, "device-key.pem"), "utf8")).toBe(keyPem);

    // persistDeviceId records the cloud id without changing identity.
    const persisted = await persistDeviceId(dataDir, STUB_DEVICE_ID);
    expect(persisted).toEqual({ deviceId: STUB_DEVICE_ID, fingerprint: first.fingerprint });
    const third = await ensureDeviceIdentity(dataDir);
    expect(third).toEqual({ deviceId: STUB_DEVICE_ID, fingerprint: first.fingerprint });
  });

  it("a corrupt stored key is a typed DeviceIdentityError (no silent regeneration, no key material echoed)", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "as-device-corrupt-"));
    trackCleanup(async () => {
      await rm(rootDir, { recursive: true, force: true });
    });
    const dataDir = path.join(rootDir, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, "device-key.pem"), "not-a-real-key-sentinel", "utf8");

    const err: unknown = await ensureDeviceIdentity(dataDir).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DeviceIdentityError);
    expect((err as DeviceIdentityError).code).toBe("device_identity_failed");
    expect(String((err as Error).message)).not.toContain("not-a-real-key-sentinel");
  });

  it("D-06: signRegisterChallenge verifies against the exported SPKI (roundtrip)", async () => {
    const rootDir = await mkdtemp(path.join(tmpdir(), "as-device-pop-"));
    trackCleanup(async () => {
      await rm(rootDir, { recursive: true, force: true });
    });
    const dataDir = path.join(rootDir, "data");
    const identity = await ensureDeviceIdentity(dataDir);

    const spkiBase64 = publicKeySpkiBase64(identity);
    const der = Buffer.from(spkiBase64, "base64");
    // The exported SPKI hashes to the identity fingerprint…
    expect(createHash("sha256").update(der).digest("hex")).toBe(identity.fingerprint);
    // …and a signature over the register challenge verifies with it,
    // while a tampered challenge does not.
    const issuedAt = "2026-12-12T00:00:00.000Z";
    const signature = signRegisterChallenge(identity, identity.fingerprint, issuedAt);
    const publicKey = createPublicKey({ key: der, format: "der", type: "spki" });
    const payload = Buffer.from(
      `agentstore-device-register:${identity.fingerprint}:${issuedAt}`,
      "utf8",
    );
    expect(verify(null, payload, publicKey, Buffer.from(signature, "base64"))).toBe(true);
    const tampered = Buffer.from(
      `agentstore-device-register:${identity.fingerprint}:2026-12-12T00:01:00.000Z`,
      "utf8",
    );
    expect(verify(null, tampered, publicKey, Buffer.from(signature, "base64"))).toBe(false);
  });
});

describe("device registration + revocation gate (C-2 v1)", () => {
  it("pair success triggers POST /v1/devices/register with the Bearer token; status shows registered device", async () => {
    const stub = await startStubCloud();
    const core = await startCore();
    const token = "register-me-token";
    const pairRes = await pairOk(core, token, stub.baseUrl);
    expect(pairRes.status).toBe(200);

    const registers = stub.registerRequests();
    expect(registers).toHaveLength(1);
    expect(registers[0]?.method).toBe("POST");
    expect(registers[0]?.authorization).toBe(`Bearer ${token}`);
    const body = JSON.parse(registers[0]?.body ?? "{}") as Record<string, unknown>;
    expect(body["os"]).toBe(process.platform);
    expect(body["arch"]).toBe(process.arch);
    expect(body["coreVersion"]).toBe("0.1.0");
    expect(typeof body["name"]).toBe("string");
    expect((body["name"] as string).length).toBeGreaterThan(0);
    expect((body["name"] as string).length).toBeLessThanOrEqual(120);
    expect(body["publicKeyFingerprint"]).toMatch(/^[0-9a-f]{64}$/);

    const device = await statusDevice(core);
    expect(device["state"]).toBe("registered");
    expect(device["deviceId"]).toBe(STUB_DEVICE_ID);
    expect(device["fingerprint"]).toBe(body["publicKeyFingerprint"]);

    // Persisted in both the credential store and device.json.
    expect(core.store.getDeviceId()).toBe(STUB_DEVICE_ID);
    const identityOnDisk = JSON.parse(
      await readFile(path.join(core.dataDir, "device.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(identityOnDisk["deviceId"]).toBe(STUB_DEVICE_ID);
    expect(identityOnDisk["fingerprint"]).toBe(body["publicKeyFingerprint"]);
    // The token still never leaks into status.
    const statusRes = await rawRequest(core.port, { path: "/v1/status" });
    expect(statusRes.text).not.toContain(token);
  });

  it("register endpoint 500: pair still 200, status device.state is registration_failed", async () => {
    const stub = await startStubCloud();
    stub.setRegisterResponse(500, { error: { code: "server_error", message: "boom" } });
    const core = await startCore();
    const pairRes = await pairOk(core, "register-fails-token", stub.baseUrl);
    expect(pairRes.status).toBe(200);
    expect(stub.registerRequests()).toHaveLength(1);

    const device = await statusDevice(core);
    expect(device["state"]).toBe("registration_failed");
    expect(device["deviceId"]).toBeUndefined();
    expect(device["fingerprint"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("D-06: register 409 fingerprint_key_mismatch: pair still 200, status device.state is registration_failed", async () => {
    const stub = await startStubCloud();
    stub.setRegisterResponse(409, {
      error: { code: "fingerprint_key_mismatch", message: "This device fingerprint is already registered with a different key." },
    });
    const core = await startCore();
    const pairRes = await pairOk(core, "mismatch-token", stub.baseUrl);
    expect(pairRes.status).toBe(200);
    expect(stub.registerRequests()).toHaveLength(1);

    const device = await statusDevice(core);
    expect(device["state"]).toBe("registration_failed");
    expect(device["deviceId"]).toBeUndefined();
  });

  it("D-06: register sends SPKI + issuedAt + a signature that verifies against that SPKI", async () => {
    const stub = await startStubCloud();
    const core = await startCore();
    expect((await pairOk(core, "pop-token", stub.baseUrl)).status).toBe(200);

    const registers = stub.registerRequests();
    expect(registers).toHaveLength(1);
    const body = JSON.parse(registers[0]?.body ?? "{}") as Record<string, unknown>;
    const spki = body["publicKeySpki"];
    const issuedAt = body["issuedAt"];
    const signature = body["signature"];
    const fingerprint = body["publicKeyFingerprint"];
    expect(typeof spki).toBe("string");
    expect((spki as string).length).toBeLessThanOrEqual(600);
    expect(typeof issuedAt).toBe("string");
    expect(Number.isNaN(Date.parse(issuedAt as string))).toBe(false);
    expect(typeof signature).toBe("string");

    const der = Buffer.from(spki as string, "base64");
    expect(createHash("sha256").update(der).digest("hex")).toBe(fingerprint);
    const publicKey = createPublicKey({ key: der, format: "der", type: "spki" });
    const payload = Buffer.from(
      `agentstore-device-register:${fingerprint as string}:${issuedAt as string}`,
      "utf8",
    );
    expect(verify(null, payload, publicKey, Buffer.from(signature as string, "base64"))).toBe(true);
  });

  it("D-06: a stub-issued deviceToken is persisted to device-token.txt (0600 where POSIX) and read back", async () => {
    const stub = await startStubCloud();
    stub.setRegisterResponse(201, {
      deviceId: STUB_DEVICE_ID,
      status: "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      deviceToken: STUB_DEVICE_TOKEN,
    });
    const core = await startCore();
    expect((await pairOk(core, "device-token-token", stub.baseUrl)).status).toBe(200);

    const onDisk = await readFile(path.join(core.dataDir, "device-token.txt"), "utf8");
    expect(onDisk.trim()).toBe(STUB_DEVICE_TOKEN);
    expect(await readDeviceToken(core.dataDir)).toBe(STUB_DEVICE_TOKEN);
    if (process.platform !== "win32") {
      const info = await stat(path.join(core.dataDir, "device-token.txt"));
      expect(info.mode & 0o777).toBe(0o600);
    }
    // …and never leaks into status.
    const device = await statusDevice(core);
    expect(device["state"]).toBe("registered");
    const statusRes = await rawRequest(core.port, { path: "/v1/status" });
    expect(statusRes.text).not.toContain(STUB_DEVICE_TOKEN);
  });

  it("D-06: policy fetch sends x-agentstore-device-token from the persisted file (plus the device id)", async () => {
    const stub = await startStubCloud();
    stub.setRegisterResponse(201, {
      deviceId: STUB_DEVICE_ID,
      status: "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      deviceToken: STUB_DEVICE_TOKEN,
    });
    const core = await startCore();
    expect((await pairOk(core, "policy-header-token", stub.baseUrl)).status).toBe(200);

    // The agents proxy refreshes policy before proxying — that fetch
    // (after registration persisted the token) must carry both headers.
    const res = await rawRequest(core.port, { path: "/v1/agents" });
    expect(res.status).toBe(200);
    const policyReqs = stub.requests.filter((r) => r.url.split("?")[0] === "/v1/devices/policy");
    const last = policyReqs.at(-1);
    expect(last?.deviceTokenHeader).toBe(STUB_DEVICE_TOKEN);
    expect(last?.deviceIdHeader).toBe(STUB_DEVICE_ID);
  });

  it("policy deviceStatus revoked: GET /v1/agents is 403 device_revoked and status passes deviceStatus through", async () => {
    const stub = await startStubCloud();
    const core = await startCore();
    expect((await pairOk(core, "revoked-device-token", stub.baseUrl)).status).toBe(200);

    stub.setPolicyResponse(200, { ...policyBody(false), deviceStatus: "revoked" });
    const res = await rawRequest(core.port, { path: "/v1/agents" });
    expect(res.status).toBe(403);
    expect(errorCode(res.json)).toBe("device_revoked");

    // The agents-gate policy fetch (the LAST one; the pair-time fetch
    // predates registration) carried the registered device id header.
    const policyReqs = stub.requests.filter((r) => r.url.split("?")[0] === "/v1/devices/policy");
    expect(policyReqs.at(-1)?.deviceIdHeader).toBe(STUB_DEVICE_ID);

    const policy = await statusPolicy(core);
    expect(policy["deviceStatus"]).toBe("revoked");
  });

  it("startup with a stored pairing registers again (second server, same data dir, same fingerprint)", async () => {
    const stub = await startStubCloud();
    const core = await startCore({ cloudBaseUrl: stub.baseUrl });
    expect((await pairOk(core, "restart-register-token", stub.baseUrl)).status).toBe(200);
    expect(stub.registerRequests()).toHaveLength(1);
    const firstFingerprint = (
      JSON.parse(stub.registerRequests()[0]?.body ?? "{}") as Record<string, unknown>
    )["publicKeyFingerprint"];

    // Restart: fresh store + server over the same data dir.
    const store2 = new LocalConfigStore(core.dataDir);
    await store2.load();
    expect(store2.isPaired()).toBe(true);
    const server2 = createLocalCoreServer(core.config, store2);
    trackCleanup(async () => {
      server2.closeAllConnections();
      await new Promise<void>((resolve) => server2.close(() => resolve()));
    });
    await new Promise<void>((resolve) => server2.listen(0, "127.0.0.1", resolve));

    // Startup registration is fire-and-forget: poll until it lands.
    await expect
      .poll(() => stub.registerRequests().length, { timeout: 5000 })
      .toBe(2);
    const second = stub.registerRequests()[1];
    expect(second?.authorization).toBe("Bearer restart-register-token");
    const secondBody = JSON.parse(second?.body ?? "{}") as Record<string, unknown>;
    expect(secondBody["publicKeyFingerprint"]).toBe(firstFingerprint);
  });
});
