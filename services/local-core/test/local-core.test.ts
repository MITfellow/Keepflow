/**
 * Local Core contract tests (ADR-0017 v1): real HTTP servers on ephemeral
 * loopback ports, a stub cloud API, and temp data/agents trees under the
 * OS temp dir. No network beyond 127.0.0.1, no sleeps, no shared state
 * between tests (each test starts its own core unless noted).
 */
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { afterAll, describe, expect, it } from "vitest";

import { loadConfig, type LocalCoreConfig } from "../src/config.js";
import { createLocalCoreServer } from "../src/server.js";
import { LocalConfigStore } from "../src/store.js";

/* ------------------------------ test harness ------------------------------ */

const cleanups: Array<() => Promise<void>> = [];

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
  config: LocalCoreConfig;
  store: LocalConfigStore;
  port: number;
}

async function startCore(
  overrides: { cloudBaseUrl?: string; agentsDirs?: string[] } = {},
): Promise<CoreHandle> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "as-local-core-"));
  const dataDir = path.join(rootDir, "data");
  const agentsDir = path.join(rootDir, "agents");
  await mkdir(agentsDir, { recursive: true });
  const config: LocalCoreConfig = {
    port: 0,
    cloudBaseUrl: overrides.cloudBaseUrl ?? `http://127.0.0.1:${await closedPort()}`,
    dataDir,
    agentsDirs: overrides.agentsDirs ?? [agentsDir],
  };
  const store = new LocalConfigStore(dataDir);
  await store.load();
  const server = createLocalCoreServer(config, store);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  trackCleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true });
  });
  return { rootDir, dataDir, agentsDir, config, store, port };
}

interface RecordedCloudRequest {
  method: string;
  url: string;
  authorization: string | undefined;
}

interface StubCloud {
  baseUrl: string;
  port: number;
  requests: RecordedCloudRequest[];
  setAgentsResponse(status: number, body: unknown): void;
  setPolicyResponse(status: number, body: unknown): void;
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
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      authorization: req.headers.authorization,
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
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "Not found." } }));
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
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers ?? {},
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
    expect(shell.text).toContain(
      "Local Core companion — agent execution runs in the cloud sandbox; this connects your machine to AgentStore.",
    );
    expect(shell.text).toContain('<script src="/app.js"');
    expect(shell.text).not.toContain("<script>");
    expect(shell.text).toContain("agentstore local pair --token-env AGENTSTORE_TOKEN");

    const js = await rawRequest(core.port, { path: "/app.js" });
    expect(js.status).toBe(200);
    expect(js.headers["content-type"]).toContain("javascript");
    expect(js.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(js.text).toContain("x-agentstore-core");
    expect(js.text).toContain("/v1/status");
    expect(js.text).toContain("/v1/agents");
    expect(js.text).toContain("/v1/local-agents");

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
});
