/**
 * Local Core verbs (ADR-0017) + top-level extended `doctor`:
 * `local status|pair` against node:http stub servers on ephemeral ports,
 * never a real core/cloud. The pair token must reach the stub body and
 * must never appear in CLI output.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { main, type CliIO } from "../src/cli.js";
import type {
  HarnessMode,
  HarnessRunResult,
  HarnessSession,
  SendTaskHandlers,
  SessionTotals,
} from "../src/harness.js";
import { LOCAL_CORE_NOT_RUNNING_LINE, LOCAL_CORE_START_COMMAND } from "../src/local.js";
import { runRepl, writeTrust } from "../src/repl.js";

const TOKEN = "sentinel-pair-token-do-not-print";
const CLOUD_URL = "http://127.0.0.1:8080";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop() as Server;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function captureIO(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function startStub(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${address.port}`, server };
}

/** A URL whose server was just closed (ECONNREFUSED on connect). */
async function closedUrl(): Promise<string> {
  const { url, server } = await startStub((_req, res) => sendJson(res, 200, {}));
  servers.splice(servers.indexOf(server), 1);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return url;
}

interface CapturedPair {
  coreHeader: string | string[] | undefined;
  contentType: string | string[] | undefined;
  body: Record<string, unknown>;
}

function coreStub(captured?: CapturedPair): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && pathname === "/v1/health") {
      sendJson(res, 200, { status: "ok", service: "local-core", version: "1.2.3", uptimeMs: 65_000 });
      return;
    }
    if (req.method === "GET" && pathname === "/v1/status") {
      sendJson(res, 200, {
        paired: true,
        cloudBaseUrl: CLOUD_URL,
        cloudReachable: true,
        localAgents: 2,
      });
      return;
    }
    if (req.method === "POST" && pathname === "/v1/pair") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      if (captured !== undefined) {
        captured.coreHeader = req.headers["x-agentstore-core"];
        captured.contentType = req.headers["content-type"];
        captured.body = body;
      }
      if (req.headers["x-agentstore-core"] !== "1") {
        sendJson(res, 403, { code: "forbidden", message: "x-agentstore-core header required" });
        return;
      }
      const cloudBaseUrl = typeof body["cloudBaseUrl"] === "string" ? body["cloudBaseUrl"] : CLOUD_URL;
      sendJson(res, 200, { paired: true, cloudBaseUrl });
      return;
    }
    sendJson(res, 404, { code: "not_found", message: "unknown route" });
  };
}

function cloudStub(): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && pathname === "/readyz") {
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { code: "not_found", message: "unknown route" });
  };
}

const doctorProbe = async (cmd: string) => ({
  code: 0,
  stdout: cmd === "go" ? "go version go1.22.0 linux/amd64\n" : "Python 3.11.9\n",
  stderr: "",
});

describe("agentstore local status", () => {
  it("running + paired: human lines and exit 0", async () => {
    const { url } = await startStub(coreStub());
    const { io, out, err } = captureIO();
    const code = await main(["local", "status"], io, { env: { LOCAL_CORE_URL: url } });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out).toContain("Local Core: running (v1.2.3 uptime 65s)");
    expect(out).toContain("Paired: yes");
    expect(out).toContain(`Cloud: ${CLOUD_URL} (reachable)`);
    expect(out).toContain("Local agents: 2");
  });

  it("running + paired: --json prints the merged {core, health, status} object", async () => {
    const { url } = await startStub(coreStub());
    const { io, out } = captureIO();
    const code = await main(["local", "status", "--json"], io, { env: { LOCAL_CORE_URL: url } });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join("\n")) as Record<string, unknown>;
    expect(parsed["core"]).toBe("running");
    expect(parsed["health"]).toMatchObject({ status: "ok", service: "local-core", version: "1.2.3", uptimeMs: 65_000 });
    expect(parsed["status"]).toMatchObject({
      paired: true,
      cloudBaseUrl: CLOUD_URL,
      cloudReachable: true,
      localAgents: 2,
    });
  });

  it("not running: exit 3, honest start hint, never fake-paired (human)", async () => {
    const url = await closedUrl();
    const { io, out } = captureIO();
    const code = await main(["local", "status"], io, { env: { LOCAL_CORE_URL: url } });
    expect(code).toBe(3);
    expect(out.join("\n")).toContain(LOCAL_CORE_NOT_RUNNING_LINE);
    expect(out.join("\n")).toContain(LOCAL_CORE_START_COMMAND);
    expect(out.join("\n")).not.toContain("Paired: yes");
  });

  it("not running: --json prints {core:\"not_running\"} and exits 3", async () => {
    const url = await closedUrl();
    const { io, out } = captureIO();
    const code = await main(["local", "status", "--json"], io, { env: { LOCAL_CORE_URL: url } });
    expect(code).toBe(3);
    expect(JSON.parse(out.join("\n"))).toEqual({ core: "not_running" });
  });
});

describe("agentstore local pair", () => {
  it("missing env var: exit 2 with the exact message, no token anywhere", async () => {
    const { url } = await startStub(coreStub());
    const { io, out, err } = captureIO();
    const code = await main(["local", "pair", "--token-env", "MY_PAIR_TOKEN"], io, {
      env: { LOCAL_CORE_URL: url },
    });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("Environment variable MY_PAIR_TOKEN is not set or empty.");
    expect([...out, ...err].join("\n")).not.toContain(TOKEN);
  });

  it("empty env var: exit 2", async () => {
    const { url } = await startStub(coreStub());
    const { io, err } = captureIO();
    const code = await main(["local", "pair", "--token-env", "MY_PAIR_TOKEN"], io, {
      env: { LOCAL_CORE_URL: url, MY_PAIR_TOKEN: "   " },
    });
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("Environment variable MY_PAIR_TOKEN is not set or empty.");
  });

  it("success: stub sees header + token body; CLI output never contains the token", async () => {
    const captured: CapturedPair = { coreHeader: undefined, contentType: undefined, body: {} };
    const { url } = await startStub(coreStub(captured));
    const env = { LOCAL_CORE_URL: url, MY_PAIR_TOKEN: TOKEN };

    const human = captureIO();
    expect(
      await main(["local", "pair", "--token-env", "MY_PAIR_TOKEN", "--cloud-url", CLOUD_URL], human.io, { env }),
    ).toBe(0);
    expect(human.out.join("\n")).toContain(`Paired with ${CLOUD_URL}. Token stored locally by Local Core (not shown).`);
    expect([...human.out, ...human.err].join("\n")).not.toContain(TOKEN);
    expect(captured.coreHeader).toBe("1");
    expect(captured.contentType).toContain("application/json");
    expect(captured.body).toEqual({ token: TOKEN, cloudBaseUrl: CLOUD_URL });

    const json = captureIO();
    expect(await main(["local", "pair", "--token-env", "MY_PAIR_TOKEN", "--json"], json.io, { env })).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toEqual({ paired: true, cloudBaseUrl: CLOUD_URL });
    expect([...json.out, ...json.err].join("\n")).not.toContain(TOKEN);
  });

  it("core down: exit 3 with the start hint", async () => {
    const url = await closedUrl();
    const { io, out, err } = captureIO();
    const code = await main(["local", "pair", "--token-env", "MY_PAIR_TOKEN"], io, {
      env: { LOCAL_CORE_URL: url, MY_PAIR_TOKEN: TOKEN },
    });
    expect(code).toBe(3);
    expect([...out, ...err].join("\n")).toContain(LOCAL_CORE_START_COMMAND);
    expect([...out, ...err].join("\n")).not.toContain(TOKEN);
  });

  it("core 403: exit 1 printing the core code and message (token redacted)", async () => {
    const { url } = await startStub(async (_req, res) => {
      sendJson(res, 403, { code: "forbidden", message: `pairing denied for ${TOKEN}` });
    });
    const { io, out, err } = captureIO();
    const code = await main(["local", "pair", "--token-env", "MY_PAIR_TOKEN"], io, {
      env: { LOCAL_CORE_URL: url, MY_PAIR_TOKEN: TOKEN },
    });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("forbidden");
    expect(err.join("\n")).toContain("pairing denied");
    expect([...out, ...err].join("\n")).not.toContain(TOKEN);
  });
});

describe("agentstore doctor (top-level, extended)", () => {
  it("all required checks ok: checklist exit 0 and --json shape", async () => {
    const core = await startStub(coreStub());
    const cloud = await startStub(cloudStub());
    const env = {
      LOCAL_CORE_URL: core.url,
      AGENTSTORE_API_URL: cloud.url,
      AGENTSTORE_TOKEN: TOKEN,
    };

    const human = captureIO();
    expect(await main(["doctor"], human.io, { env, probe: doctorProbe, cwd: process.cwd() })).toBe(0);
    const text = human.out.join("\n");
    expect(text).toMatch(/^ok  node — /m);
    expect(text).toMatch(/^ok  cloud-api — .*\/readyz ok/m);
    expect(text).toMatch(/^ok  local-core — running \(v1\.2\.3\)/m);
    expect(text).toMatch(/^ok  agentstore-token — AGENTSTORE_TOKEN present$/m);
    expect([...human.out, ...human.err].join("\n")).not.toContain(TOKEN);

    const json = captureIO();
    expect(await main(["doctor", "--json"], json.io, { env, probe: doctorProbe, cwd: process.cwd() })).toBe(0);
    const parsed = JSON.parse(json.out.join("\n")) as {
      checks: { name: string; status: string; detail: string }[];
      ok: boolean;
    };
    expect(parsed.ok).toBe(true);
    const byName = new Map(parsed.checks.map((c) => [c.name, c]));
    expect(byName.get("node")?.status).toBe("ok");
    expect(byName.get("cloud-api")?.status).toBe("ok");
    expect(byName.get("local-core")?.status).toBe("ok");
    expect(byName.get("agentstore-token")).toMatchObject({ status: "ok", detail: "AGENTSTORE_TOKEN present" });
    // Pre-existing doctor rows ride along.
    expect(byName.get("python3.11")?.status).toBe("ok");
    expect(byName.get("go")?.status).toBe("ok");
    expect(json.out.join("\n")).not.toContain(TOKEN);
  });

  it("cloud API down: exit 1 with a fail cloud-api check", async () => {
    const core = await startStub(coreStub());
    const deadCloud = await closedUrl();
    const env = { LOCAL_CORE_URL: core.url, AGENTSTORE_API_URL: deadCloud, AGENTSTORE_TOKEN: TOKEN };
    const { io, out } = captureIO();
    expect(await main(["doctor"], io, { env, probe: doctorProbe, cwd: process.cwd() })).toBe(1);
    expect(out.join("\n")).toMatch(/^fail  cloud-api — .*unreachable/m);
  });

  it("core absent: warn + exit 0, but --strict makes it fail + exit 1", async () => {
    const cloud = await startStub(cloudStub());
    const deadCore = await closedUrl();
    const env = { LOCAL_CORE_URL: deadCore, AGENTSTORE_API_URL: cloud.url, AGENTSTORE_TOKEN: TOKEN };

    const relaxed = captureIO();
    expect(await main(["doctor"], relaxed.io, { env, probe: doctorProbe, cwd: process.cwd() })).toBe(0);
    expect(relaxed.out.join("\n")).toMatch(/^warn  local-core — not running at .*start it with: pnpm --filter @agentstore\/local-core build && pnpm --filter @agentstore\/local-core start/m);

    const strict = captureIO();
    expect(await main(["doctor", "--strict"], strict.io, { env, probe: doctorProbe, cwd: process.cwd() })).toBe(1);
    expect(strict.out.join("\n")).toMatch(/^fail  local-core — not running/m);

    const strictJson = captureIO();
    expect(await main(["doctor", "--strict", "--json"], strictJson.io, { env, probe: doctorProbe, cwd: process.cwd() })).toBe(1);
    const parsed = JSON.parse(strictJson.out.join("\n")) as {
      checks: { name: string; status: string; detail: string }[];
      ok: boolean;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.checks.find((c) => c.name === "local-core")?.status).toBe("fail");
  });

  it("legacy `agent doctor` (no flags) keeps its table output and required-node semantics", async () => {
    const { io, out } = captureIO();
    const code = await main(["agent", "doctor"], io, { cwd: process.cwd(), env: {}, probe: doctorProbe });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("doctor: required checks pass");
    expect(out.join("\n")).toContain("python3.11");
    expect(out.join("\n")).not.toContain("cloud-api");
  });
});

describe("agentstore local status policy (ADR-0020)", () => {
  function coreStubWithPolicy(policy: Record<string, unknown> | undefined): (
    req: IncomingMessage,
    res: ServerResponse,
  ) => void {
    return (req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (req.method === "GET" && pathname === "/v1/health") {
        sendJson(res, 200, { status: "ok", service: "local-core", version: "1.2.3", uptimeMs: 65_000 });
        return;
      }
      if (req.method === "GET" && pathname === "/v1/status") {
        sendJson(res, 200, {
          paired: true,
          cloudBaseUrl: CLOUD_URL,
          cloudReachable: true,
          localAgents: 2,
          ...(policy !== undefined ? { policy } : {}),
        });
        return;
      }
      sendJson(res, 404, { code: "not_found", message: "unknown route" });
    };
  }

  it("status payload with policy kill_switch: human output contains the Policy line", async () => {
    const { url } = await startStub(
      coreStubWithPolicy({ state: "kill_switch", fetchedAt: "2026-12-11T00:00:00.000Z", expiresAt: "2026-12-11T00:05:00.000Z" }),
    );
    const { io, out } = captureIO();
    const code = await main(["local", "status"], io, { env: { LOCAL_CORE_URL: url } });
    expect(code).toBe(0);
    expect(out).toContain("Policy: kill_switch");
  });

  it("status payload WITHOUT a policy field (old core): no Policy line (back-compat)", async () => {
    const { url } = await startStub(coreStubWithPolicy(undefined));
    const { io, out } = captureIO();
    const code = await main(["local", "status"], io, { env: { LOCAL_CORE_URL: url } });
    expect(code).toBe(0);
    expect(out.join("\n")).not.toContain("Policy:");
    // The classic four lines are unchanged.
    expect(out).toContain("Local Core: running (v1.2.3 uptime 65s)");
    expect(out).toContain("Local agents: 2");
  });

  it("--json passes the raw status (incl. policy) through unchanged", async () => {
    const policy = { state: "expired", fetchedAt: null, expiresAt: null };
    const { url } = await startStub(coreStubWithPolicy(policy));
    const { io, out } = captureIO();
    const code = await main(["local", "status", "--json"], io, { env: { LOCAL_CORE_URL: url } });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join("\n")) as Record<string, unknown>;
    expect(parsed["status"]).toMatchObject({ policy });
  });
});

describe("agentstore local status device (C-2 v1)", () => {
  function coreStubWithDevice(
    device: Record<string, unknown> | undefined,
  ): (req: IncomingMessage, res: ServerResponse) => void {
    return (req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (req.method === "GET" && pathname === "/v1/health") {
        sendJson(res, 200, { status: "ok", service: "local-core", version: "1.2.3", uptimeMs: 65_000 });
        return;
      }
      if (req.method === "GET" && pathname === "/v1/status") {
        sendJson(res, 200, {
          paired: true,
          cloudBaseUrl: CLOUD_URL,
          cloudReachable: true,
          localAgents: 2,
          ...(device !== undefined ? { device } : {}),
        });
        return;
      }
      sendJson(res, 404, { code: "not_found", message: "unknown route" });
    };
  }

  it("status payload with a registered device: human output shows Device: <id8> (<state>), never the full fingerprint", async () => {
    const fingerprint = "f".repeat(64);
    const { url } = await startStub(
      coreStubWithDevice({
        state: "registered",
        deviceId: "12345678-1234-4234-8234-123456789abc",
        fingerprint,
      }),
    );
    const { io, out } = captureIO();
    const code = await main(["local", "status"], io, { env: { LOCAL_CORE_URL: url } });
    expect(code).toBe(0);
    expect(out).toContain("Device: 12345678 (registered)");
    expect(out.join("\n")).not.toContain(fingerprint);
  });

  it("status payload WITHOUT a device field (old core): no Device line (back-compat)", async () => {
    const { url } = await startStub(coreStubWithDevice(undefined));
    const { io, out } = captureIO();
    const code = await main(["local", "status"], io, { env: { LOCAL_CORE_URL: url } });
    expect(code).toBe(0);
    expect(out.join("\n")).not.toContain("Device:");
    expect(out).toContain("Local agents: 2");
  });

  it("device block without a deviceId yet: Device: unknown (<state>)", async () => {
    const { url } = await startStub(coreStubWithDevice({ state: "unregistered" }));
    const { io, out } = captureIO();
    const code = await main(["local", "status"], io, { env: { LOCAL_CORE_URL: url } });
    expect(code).toBe(0);
    expect(out).toContain("Device: unknown (unregistered)");
  });
});

describe("REPL boot policy notice (ADR-0020)", () => {
  const NOTICE =
    "Notice: workspace kill switch is ON / device policy expired — Local Core will refuse pairing and agent lists until resolved.";

  class BootFakeSession implements HarnessSession {
    private mode: HarnessMode = "ask";

    constructor(
      readonly entry: string,
      readonly cwd: string,
    ) {}

    getMode(): HarnessMode {
      return this.mode;
    }

    setMode(mode: HarnessMode): void {
      this.mode = mode;
    }

    async sendTask(_text: string, _handlers?: SendTaskHandlers): Promise<HarnessRunResult> {
      return {
        runId: "boot-fake",
        status: "completed",
        output: {},
        steps: 0,
        approvalBlocked: false,
        stepsExceeded: false,
        approvals: [],
      };
    }

    async steer(text: string, handlers?: SendTaskHandlers): Promise<HarnessRunResult> {
      return this.sendTask(text, handlers);
    }

    async stop(): Promise<void> {}

    async close(): Promise<void> {}

    totals(): SessionTotals {
      return { runs: 0, steps: 0 };
    }
  }

  async function runBootRepl(
    probe: () => Promise<{ policy?: { state?: string } } | null>,
  ): Promise<{ code: number; text: string }> {
    const cwd = mkdtempSync(path.join(tmpdir(), "local-policy-proj-"));
    const homeDir = mkdtempSync(path.join(tmpdir(), "local-policy-home-"));
    try {
      const entry = path.join(cwd, "agent.ts");
      writeFileSync(entry, "// fake entry\n", "utf8");
      // D-04: trust lives in the home store now; seed it under homeDir.
      writeTrust(
        cwd,
        { trusted: true, approvals: [], updatedAt: "2026-12-11T00:00:00.000Z" },
        {},
        homeDir,
      );
      const input = new PassThrough();
      const output = new PassThrough();
      let text = "";
      output.on("data", (chunk: Buffer) => {
        text += chunk.toString();
      });
      const promise = runRepl({
        stdin: input,
        stdout: output,
        isTTY: false,
        cwd,
        entry,
        homeDir,
        env: {},
        sessionFactory: () => new BootFakeSession(entry, cwd),
        localCorePolicyProbe: probe,
        nowIso: () => "2026-12-11T00:00:00.000Z",
      });
      input.write("/quit\n");
      const code = await promise;
      return { code, text };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  }

  it("kill_switch policy at boot: notice line prints once, REPL still quits 0", async () => {
    const { code, text } = await runBootRepl(async () => ({
      policy: { state: "kill_switch", fetchedAt: null, expiresAt: null },
    }));
    expect(code).toBe(0);
    expect(text).toContain("New session");
    expect(text).toContain(NOTICE);
    expect(text.split(NOTICE)).toHaveLength(2);
  });

  it("ok policy at boot: no notice line", async () => {
    const { code, text } = await runBootRepl(async () => ({ policy: { state: "ok" } }));
    expect(code).toBe(0);
    expect(text).not.toContain("Notice:");
  });

  it("probe failure at boot: swallowed, REPL boots and quits 0 without a notice", async () => {
    const { code, text } = await runBootRepl(async () => {
      throw new Error("core exploded");
    });
    expect(code).toBe(0);
    expect(text).toContain("New session");
    expect(text).not.toContain("Notice:");
  });
});

describe("agentstore local token", () => {
  const tokenDirs: string[] = [];
  afterEach(() => {
    while (tokenDirs.length > 0) rmSync(tokenDirs.pop() as string, { recursive: true, force: true });
  });

  function tokenDirWith(content: string | null): string {
    const dir = mkdtempSync(path.join(tmpdir(), "local-token-"));
    tokenDirs.push(dir);
    if (content !== null) writeFileSync(path.join(dir, "core-token.txt"), content, "utf8");
    return dir;
  }

  it("prints the token file content to stdout only; exit 0", async () => {
    const dir = tokenDirWith("sentinel-core-token-value\n");
    const { io, out, err } = captureIO();
    const code = await main(["local", "token"], io, { env: { LOCAL_CORE_DATA_DIR: dir } });
    expect(code).toBe(0);
    expect(out).toEqual(["sentinel-core-token-value"]);
    expect(err).toEqual([]);
  });

  it("missing token file exits 1 with a start-Local-Core hint on stderr", async () => {
    const dir = tokenDirWith(null);
    const { io, out, err } = captureIO();
    const code = await main(["local", "token"], io, { env: { LOCAL_CORE_DATA_DIR: dir } });
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain("start Local Core first");
    expect(err.join("\n")).toContain(path.join(dir, "core-token.txt"));
  });

  it("--path prints only the file path (safe) and exits 0 even when missing", async () => {
    const dir = tokenDirWith(null);
    const { io, out, err } = captureIO();
    const code = await main(["local", "token", "--path"], io, { env: { LOCAL_CORE_DATA_DIR: dir } });
    expect(code).toBe(0);
    expect(out).toEqual([path.join(dir, "core-token.txt")]);
    expect(err).toEqual([]);
  });

  it("help warns the token is a secret; unknown local command lists token", async () => {
    const a = captureIO();
    expect(await main(["local", "token", "--help"], a.io, { env: {} })).toBe(0);
    expect(a.out.join("\n")).toContain("SECRET");
    expect(a.out.join("\n")).toContain("never share");
    const b = captureIO();
    expect(await main(["local", "bogus"], b.io, { env: {} })).toBe(1);
    expect(b.err.join("\n")).toContain("Known: status, pair, token.");
  });
});

describe("local status/pair send the per-install core token (D-01 gate)", () => {
  function tokenDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), "agentstore-core-token-"));
    writeFileSync(path.join(dir, "core-token.txt"), "tok-from-file-123\n", "utf8");
    return dir;
  }

  it("status: x-agentstore-core-token header sent from the token file", async () => {
    const seen: string[] = [];
    const { url } = await startStub((req, res) => {
      if (req.url?.includes("/v1/status")) seen.push(String(req.headers["x-agentstore-core-token"] ?? ""));
      void coreStub()(req, res);
    });
    const dir = tokenDir();
    try {
      const { io } = captureIO();
      const code = await main(["local", "status"], io, {
        env: { LOCAL_CORE_URL: url, LOCAL_CORE_DATA_DIR: dir },
      });
      expect(code).toBe(0);
      expect(seen).toEqual(["tok-from-file-123"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pair: x-agentstore-core-token header sent alongside x-agentstore-core", async () => {
    const seen: string[] = [];
    const { url } = await startStub((req, res) => {
      if (req.url?.includes("/v1/pair")) seen.push(String(req.headers["x-agentstore-core-token"] ?? ""));
      void coreStub()(req, res);
    });
    const dir = tokenDir();
    try {
      const { io } = captureIO();
      const code = await main(["local", "pair", "--token-env", "AGENTSTORE_TOKEN"], io, {
        env: { LOCAL_CORE_URL: url, LOCAL_CORE_DATA_DIR: dir, AGENTSTORE_TOKEN: TOKEN },
      });
      expect(code).toBe(0);
      expect(seen).toEqual(["tok-from-file-123"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("no token file: requests still go out (older cores), no header invented", async () => {
    const seen: string[] = [];
    const { url } = await startStub((req, res) => {
      if (req.url?.includes("/v1/status")) seen.push(String(req.headers["x-agentstore-core-token"] ?? "ABSENT"));
      void coreStub()(req, res);
    });
    const dir = mkdtempSync(path.join(tmpdir(), "agentstore-core-token-"));
    try {
      const { io } = captureIO();
      const code = await main(["local", "status"], io, {
        env: { LOCAL_CORE_URL: url, LOCAL_CORE_DATA_DIR: dir },
      });
      expect(code).toBe(0);
      expect(seen).toEqual(["ABSENT"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
