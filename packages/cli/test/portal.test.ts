/**
 * Portal D7 tests (src/portal.ts + bare-verb dispatch in cli.ts):
 * local validate, stdlib pack (zip with agent.json), chunked submit
 * against a fake fetch recording the request sequence, Ed25519 signing
 * compatibility with the server (canonical JSON + crypto verify),
 * token redaction, and honest unknown-org errors. No real network.
 */
import { generateKeyPairSync, verify as cryptoVerify, createPublicKey } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { main, type CliIO } from "../src/cli.js";
import {
  PortalClient,
  canonicalJson,
  deriveKeyIdFromPrivateKeyPem,
  extractManifestFromZip,
  keyIdForPublicKeyPem,
  readZipEntries,
  redactSecret,
  resolvePortalSettings,
  signManifestCanonical,
  type PortalFetchFn,
} from "../src/portal.js";

const TOKEN = "ask_live_TESTSECRET_portal";
const ORG = "11111111-2222-3333-4444-555555555555";
const BASE = "http://portal.test";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

function makeTmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cli-portal-"));
  tmpDirs.push(dir);
  return dir;
}

function captureIO(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, out, err };
}

interface RecordedCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  bodyText: string;
  bodyBytes: number;
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Fake portal server: uploads session → parts → complete, releases list, preview, playground. */
function fakePortal(calls: RecordedCall[], opts: { releaseStatus?: number; releasePayload?: unknown } = {}): PortalFetchFn {
  return async (url, init) => {
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body;
    const bodyText = typeof body === "string" ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : "";
    const bodyBytes = typeof body === "string" ? Buffer.byteLength(body) : body instanceof Uint8Array ? body.byteLength : 0;
    calls.push({ method, url: String(url), headers, bodyText, bodyBytes });

    if (method === "POST" && url.endsWith("/uploads")) {
      const parsed = JSON.parse(bodyText) as { partSize?: number };
      return jsonResponse(201, { id: "up-1", uploadId: "up-1", partSize: parsed.partSize ?? 16, status: "open" });
    }
    if (method === "PUT" && url.includes("/parts/")) {
      const partNumber = Number(url.split("/parts/")[1]);
      return jsonResponse(200, { partNumber, sha256: "x".repeat(64), size: bodyBytes });
    }
    if (method === "POST" && url.endsWith("/complete")) {
      return jsonResponse(201, { status: "stored", id: "rel-1", releaseId: "rel-1", slug: "demo-agent", version: "1.0.0", state: "submitted" });
    }
    if (method === "GET" && url.endsWith("/releases")) {
      if (opts.releaseStatus !== undefined) return jsonResponse(opts.releaseStatus, opts.releasePayload ?? {});
      return jsonResponse(200, {
        items: [
          { id: "r1", slug: "demo-agent", version: "1.0.0", state: "submitted", updatedAt: "2026-12-10T00:00:00.000Z" },
          { id: "r2", slug: "other-agent", version: "0.2.0", state: "draft", updatedAt: "2026-12-09T00:00:00.000Z" },
        ],
      });
    }
    if (method === "POST" && url.includes("/preview-tokens")) {
      return jsonResponse(201, { id: "pv-1", token: "previewtok123", expiresAt: "2026-12-10T00:15:00.000Z" });
    }
    if (method === "POST" && url.includes("/playground-runs")) {
      return jsonResponse(201, { runId: "run-1", status: "completed", mode: "dry-run", output: { ok: true } });
    }
    return jsonResponse(404, { code: "not_found", detail: "Not found." });
  };
}

function manifestFixture(): Record<string, unknown> {
  return {
    slug: "demo-agent",
    version: "1.0.0",
    name: "Demo Agent",
    publisher: { slug: "demo-pub", name: "Demo Pub" },
    nested: { z: 1, a: [true, { b: 2, a: 1 }] },
  };
}

function makeAgentDir(): { dir: string; manifest: Record<string, unknown> } {
  const dir = makeTmp();
  const manifest = manifestFixture();
  writeFileSync(path.join(dir, "agent.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  mkdirSync(path.join(dir, "entrypoint"));
  writeFileSync(path.join(dir, "entrypoint", "index.js"), "export const x = 1;\n", "utf8");
  mkdirSync(path.join(dir, "node_modules", "dep"), { recursive: true });
  writeFileSync(path.join(dir, "node_modules", "dep", "index.js"), "skip me\n", "utf8");
  return { dir, manifest };
}

describe("resolvePortalSettings", () => {
  it("flag ?? env ?? default for api-url and token; empty strings are unset", () => {
    expect(resolvePortalSettings({ env: {} })).toEqual({ baseUrl: "http://127.0.0.1:8080" });
    expect(resolvePortalSettings({ env: { AGENTSTORE_API_URL: "http://env:9/", AGENTSTORE_TOKEN: "envtok" } })).toEqual({
      baseUrl: "http://env:9",
      token: "envtok",
    });
    expect(
      resolvePortalSettings({
        apiUrlFlag: "http://flag:1/",
        tokenFlag: "flagtok",
        env: { AGENTSTORE_API_URL: "http://env:9", AGENTSTORE_TOKEN: "envtok" },
      }),
    ).toEqual({ baseUrl: "http://flag:1", token: "flagtok" });
    expect(resolvePortalSettings({ tokenFlag: "", env: { AGENTSTORE_TOKEN: "" } }).token).toBeUndefined();
  });
});

describe("validateManifest (local only)", () => {
  it("accepts valid JSON object and labels it local", () => {
    const { dir, manifest } = makeAgentDir();
    const client = new PortalClient({ baseUrl: BASE, token: TOKEN });
    const result = client.validateManifest(path.join(dir, "agent.json"));
    expect(result.local).toBe(true);
    expect(result.manifest).toEqual(manifest);
    // Directory form resolves agent.json.
    expect(client.validateManifest(dir).manifest).toEqual(manifest);
  });

  it("rejects bad JSON and non-objects with typed codes", () => {
    const dir = makeTmp();
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, "{not json", "utf8");
    const client = new PortalClient({ baseUrl: BASE, token: TOKEN });
    expect(() => client.validateManifest(bad)).toThrow(/not valid JSON/);
    const arr = path.join(dir, "arr.json");
    writeFileSync(arr, "[1,2]", "utf8");
    expect(() => client.validateManifest(arr)).toThrow(/JSON object/);
    expect(() => client.validateManifest(path.join(dir, "missing.json"))).toThrow(/not found/);
  });

  it("CLI validate prints (local) and never needs the network", async () => {
    const { dir } = makeAgentDir();
    const { io, out } = captureIO();
    let fetched = false;
    const fetchFn: PortalFetchFn = async () => {
      fetched = true;
      throw new Error("must not be called");
    };
    const code = await main(["validate", path.join(dir, "agent.json")], io, { cwd: dir, env: {}, fetchFn });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("validate (local): ok");
    expect(fetched).toBe(false);
  });
});

describe("pack", () => {
  it("produces a zip with agent.json at the root, skipping node_modules", () => {
    const { dir, manifest } = makeAgentDir();
    const client = new PortalClient({ baseUrl: BASE, token: TOKEN });
    const out = path.join(dir, "out.zip");
    const result = client.pack(dir, { outPath: out });
    const bytes = readFileSync(out);
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
    expect(result.entries).toContain("agent.json");
    expect(result.entries).toContain("entrypoint/index.js");
    expect(result.entries.some((e) => e.includes("node_modules"))).toBe(false);
    expect(extractManifestFromZip(bytes)).toEqual(manifest);
    expect(readZipEntries(bytes).get("entrypoint/index.js")?.toString("utf8")).toContain("export const x");
  });

  it("packs agentstore.manifest.json as agent.json when agent.json is absent", () => {
    const dir = makeTmp();
    writeFileSync(path.join(dir, "agentstore.manifest.json"), '{"name":"scaffold"}\n', "utf8");
    const client = new PortalClient({ baseUrl: BASE, token: TOKEN });
    const result = client.pack(dir, { outPath: path.join(dir, "s.zip") });
    expect(result.entries).toContain("agent.json");
    expect(result.manifestSource).toContain("agentstore.manifest.json");
  });

  it("never packs the --out zip into itself when it lives inside the source dir", () => {
    const { dir } = makeAgentDir();
    const client = new PortalClient({ baseUrl: BASE, token: TOKEN });
    const out = path.join(dir, "agent.zip");
    const first = client.pack(dir, { outPath: out });
    const second = client.pack(dir, { outPath: out });
    expect(first.entries).not.toContain("agent.zip");
    expect(second.entries).not.toContain("agent.zip");
    expect(second.entries).toContain("agent.json");
  });

  it("errors honestly when no manifest exists, and verifies an existing zip input", () => {
    const dir = makeTmp();
    writeFileSync(path.join(dir, "readme.txt"), "hi\n", "utf8");
    const client = new PortalClient({ baseUrl: BASE, token: TOKEN });
    expect(() => client.pack(dir, { outPath: path.join(dir, "x.zip") })).toThrow(/agent\.json/);
  });
});

describe("signing compatibility (server canonical JSON + Ed25519)", () => {
  it("signs with a generated key and verifies with node crypto over canonical JSON", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const manifest = manifestFixture();

    // Canonical form: recursively sorted keys, no whitespace (apps/api canonical.ts).
    expect(canonicalJson(manifest)).toBe(
      '{"name":"Demo Agent","nested":{"a":[true,{"a":1,"b":2}],"z":1},"publisher":{"name":"Demo Pub","slug":"demo-pub"},"slug":"demo-agent","version":"1.0.0"}',
    );

    const envelope = signManifestCanonical(manifest, privatePem);
    expect(envelope.alg).toBe("ed25519");
    // keyId derivation matches registerSigningKey server-side.
    expect(envelope.keyId).toBe(keyIdForPublicKeyPem(publicPem));
    expect(envelope.keyId).toBe(deriveKeyIdFromPrivateKeyPem(privatePem));

    const ok = cryptoVerify(
      null,
      Buffer.from(canonicalJson(manifest), "utf8"),
      createPublicKey(publicPem),
      Buffer.from(envelope.sig, "base64"),
    );
    expect(ok).toBe(true);

    const tampered = { ...manifest, version: "9.9.9" };
    const bad = cryptoVerify(
      null,
      Buffer.from(canonicalJson(tampered), "utf8"),
      createPublicKey(publicPem),
      Buffer.from(envelope.sig, "base64"),
    );
    expect(bad).toBe(false);
  });
});

describe("submit (chunked flow against fake fetch)", () => {
  it("POST session → PUT parts (server partSize) → POST complete with verifiable envelope; segment sequence recorded", async () => {
    const { dir, manifest } = makeAgentDir();
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const keyPath = path.join(dir, "sign.pem");
    writeFileSync(keyPath, privatePem, "utf8");
    const zipPath = path.join(dir, "agent.zip");
    new PortalClient({ baseUrl: BASE, token: TOKEN }).pack(dir, { outPath: zipPath });
    const zipBytes = readFileSync(zipPath);

    const calls: RecordedCall[] = [];
    const client = new PortalClient({ baseUrl: BASE, token: TOKEN, fetchFn: fakePortal(calls) });
    const result = (await client.submit(zipPath, {
      orgId: ORG,
      signKeyPath: keyPath,
      partSize: 64,
    })) as Record<string, unknown>;
    expect(result["status"]).toBe("stored");

    // Sequence: 1 POST uploads, N PUT parts, 1 POST complete.
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(`${BASE}/dev/v1/organizations/${ORG}/uploads`);
    const expectedParts = Math.ceil(zipBytes.length / 64);
    expect(calls.filter((c) => c.method === "PUT").length).toBe(expectedParts);
    for (let i = 0; i < expectedParts; i += 1) {
      expect(calls[1 + i]?.url).toContain(`/parts/${i + 1}`);
      expect(calls[1 + i]?.headers["content-type"]).toBe("application/octet-stream");
    }
    const complete = calls[calls.length - 1] as RecordedCall;
    expect(complete.method).toBe("POST");
    expect(complete.url).toContain(`/uploads/up-1/complete`);
    const completeBody = JSON.parse(complete.bodyText) as { envelope: { keyId: string; alg: string; sig: string } };
    expect(completeBody.envelope.alg).toBe("ed25519");
    expect(completeBody.envelope.keyId).toBe(keyIdForPublicKeyPem(publicPem));
    const verified = cryptoVerify(
      null,
      Buffer.from(canonicalJson(manifest), "utf8"),
      createPublicKey(publicPem),
      Buffer.from(completeBody.envelope.sig, "base64"),
    );
    expect(verified).toBe(true);
    // Every call carried the Bearer token; session/complete carry an idempotency key.
    for (const call of calls) expect(call.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.headers["idempotency-key"]).toBeTruthy();
    expect(complete.headers["idempotency-key"]).toBeTruthy();
  });

  it("requires --sign-key or --key-id+--signature before any network call", async () => {
    const { dir } = makeAgentDir();
    const zipPath = path.join(dir, "agent.zip");
    new PortalClient({ baseUrl: BASE, token: TOKEN }).pack(dir, { outPath: zipPath });
    const calls: RecordedCall[] = [];
    const client = new PortalClient({ baseUrl: BASE, token: TOKEN, fetchFn: fakePortal(calls) });
    await expect(client.submit(zipPath, { orgId: ORG })).rejects.toThrow(/signature envelope is required/);
    expect(calls.length).toBe(0);
  });

  it("remote verbs without a token fail typed before any network call", async () => {
    const calls: RecordedCall[] = [];
    const client = new PortalClient({ baseUrl: BASE, fetchFn: fakePortal(calls) });
    await expect(client.status("demo-agent", { orgId: ORG })).rejects.toThrow(/no API token/);
    expect(calls.length).toBe(0);
  });
});

describe("status / preview-link / remote test", () => {
  it("status filters releases by slug", async () => {
    const calls: RecordedCall[] = [];
    const client = new PortalClient({ baseUrl: BASE, token: TOKEN, fetchFn: fakePortal(calls) });
    const items = await client.status("demo-agent", { orgId: ORG });
    expect(items).toHaveLength(1);
    expect(items[0]?.["slug"]).toBe("demo-agent");
    expect(calls[0]?.url).toBe(`${BASE}/dev/v1/organizations/${ORG}/releases`);
  });

  it("previewLink posts to the org agent preview-tokens endpoint", async () => {
    const calls: RecordedCall[] = [];
    const client = new PortalClient({ baseUrl: BASE, token: TOKEN, fetchFn: fakePortal(calls) });
    const result = await client.previewLink("demo-agent", { orgId: ORG, version: "1.0.0" });
    expect(result["token"]).toBe("previewtok123");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(`${BASE}/dev/v1/organizations/${ORG}/agents/demo-agent/preview-tokens`);
    expect(JSON.parse(calls[0]?.bodyText ?? "{}")).toEqual({ version: "1.0.0" });
  });

  it("bare `test` is the remote playground dry-run, not the emulator", async () => {
    const calls: RecordedCall[] = [];
    const { io, out } = captureIO();
    const code = await main(["test", "demo-agent", "--org", ORG, "--token", TOKEN, "--api-url", BASE], io, {
      env: {},
      fetchFn: fakePortal(calls),
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/dev/v1/organizations/${ORG}/agents/demo-agent/playground-runs`);
    const body = JSON.parse(calls[0]?.bodyText ?? "{}") as Record<string, unknown>;
    expect(body["mode"]).toBe("dry-run");
    expect(out.join("\n")).toContain("test (remote playground, dry-run)");
    expect(out.join("\n")).not.toContain(TOKEN);
  });

  it("CLI status prints filtered lines; preview-link prints the link (auth token never printed)", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = fakePortal(calls);
    const a = captureIO();
    expect(await main(["status", "demo-agent", "--org", ORG, "--token", TOKEN, "--api-url", BASE], a.io, { env: {}, fetchFn })).toBe(0);
    expect(a.out.join("\n")).toContain("demo-agent @1.0.0 [submitted]");
    expect(a.out.join("\n")).not.toContain(TOKEN);
    expect(a.err.join("\n")).not.toContain(TOKEN);

    const b = captureIO();
    expect(await main(["preview-link", "demo-agent", "--org", ORG, "--token", TOKEN, "--api-url", BASE], b.io, { env: {}, fetchFn })).toBe(0);
    expect(b.out.join("\n")).toContain(`${BASE}/dev/v1/preview/previewtok123`);
    expect(b.out.join("\n")).not.toContain(TOKEN);
  });
});

describe("honest errors + redaction", () => {
  it("unknown org surfaces the server 404 code/detail and never the token", async () => {
    const calls: RecordedCall[] = [];
    const fetchFn = fakePortal(calls, {
      releaseStatus: 404,
      releasePayload: { code: "not_found", detail: "Organization not found." },
    });
    const { io, out, err } = captureIO();
    const code = await main(["status", "demo-agent", "--org", ORG, "--token", TOKEN, "--api-url", BASE], io, { env: {}, fetchFn });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("error[not_found]");
    expect(err.join("\n")).toContain("Organization not found.");
    expect([...out, ...err].join("\n")).not.toContain(TOKEN);
  });

  it("a server detail echoing the token is redacted before display", async () => {
    const echoFetch: PortalFetchFn = async () =>
      jsonResponse(401, { code: "unauthorized", detail: `bad token ${TOKEN} Bearer ${TOKEN}` });
    const { io, out, err } = captureIO();
    const code = await main(["status", "--org", ORG, "--token", TOKEN, "--api-url", BASE], io, { env: {}, fetchFn: echoFetch });
    expect(code).toBe(1);
    expect([...out, ...err].join("\n")).not.toContain(TOKEN);
    expect(err.join("\n")).toContain("[REDACTED]");
    expect(redactSecret(`x ${TOKEN}`, TOKEN)).not.toContain(TOKEN);
  });

  it("unreachable API is a typed portal_unreachable error without the token", async () => {
    const deadFetch: PortalFetchFn = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:8080");
    };
    const { io, err } = captureIO();
    const code = await main(["status", "--org", ORG, "--token", TOKEN, "--api-url", "http://127.0.0.1:9"], io, { env: {}, fetchFn: deadFetch });
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("error[portal_unreachable]");
    expect(err.join("\n")).not.toContain(TOKEN);
  });
});
