/**
 * AgentStoreDevClient tests with a fake fetch: asserts request paths,
 * Bearer/idempotency headers, the chunked upload sequence, problem+json
 * mapping, and that the token never appears in error messages.
 */
import { describe, expect, it } from "vitest";

import { AgentStoreDevClient, PortalClientError, redactSecret } from "../src/client.js";

const TOKEN = "ask_live_TESTSECRET_client";
const ORG = "11111111-2222-3333-4444-555555555555";
const BASE = "http://portal.test/api";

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

function fakeFetch(calls: RecordedCall[], handlers: (call: RecordedCall) => Response): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body;
    const bodyText = typeof body === "string" ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : "";
    const bodyBytes = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body instanceof Uint8Array ? body.byteLength : 0;
    const call: RecordedCall = { method, url: String(input), headers, bodyText, bodyBytes };
    calls.push(call);
    return handlers(call);
  }) as typeof fetch;
}

const envelope = { keyId: "abc123", alg: "ed25519", sig: "AAAA" };

describe("AgentStoreDevClient request shape", () => {
  it("listReleases GETs the org releases path with the Bearer header", async () => {
    const calls: RecordedCall[] = [];
    const client = new AgentStoreDevClient({
      baseUrl: `${BASE}/`,
      token: TOKEN,
      fetchFn: fakeFetch(calls, () =>
        jsonResponse(200, { items: [{ id: "r1", slug: "demo", version: "1.0.0", state: "submitted", contentHash: "h", createdAt: "t", updatedAt: "t" }] })),
    });
    const { items } = await client.listReleases(ORG);
    expect(items).toHaveLength(1);
    expect(items[0]?.["slug"]).toBe("demo");
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.url).toBe(`${BASE}/dev/v1/organizations/${ORG}/releases`);
    expect(calls[0]?.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.headers["accept"]).toBe("application/json");
  });

  it("submitReleaseManifest POSTs {manifest, envelope} with an Idempotency-Key", async () => {
    const calls: RecordedCall[] = [];
    const client = new AgentStoreDevClient({
      baseUrl: BASE,
      token: TOKEN,
      fetchFn: fakeFetch(calls, () => jsonResponse(201, { status: "stored", id: "r1" })),
    });
    await client.submitReleaseManifest(ORG, { manifest: { slug: "demo" }, envelope });
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(`${BASE}/dev/v1/organizations/${ORG}/releases`);
    expect(JSON.parse(calls[0]?.bodyText ?? "{}")).toEqual({ manifest: { slug: "demo" }, envelope });
    expect(calls[0]?.headers["content-type"]).toBe("application/json");
    expect(calls[0]?.headers["idempotency-key"]).toBeTruthy();
    expect(calls[0]?.bodyText).not.toContain(TOKEN);
  });

  it("uploadAndComplete: session → parts at server partSize → complete with envelope", async () => {
    const calls: RecordedCall[] = [];
    const client = new AgentStoreDevClient({
      baseUrl: BASE,
      token: TOKEN,
      fetchFn: fakeFetch(calls, (call) => {
        if (call.method === "POST" && call.url.endsWith("/uploads")) {
          return jsonResponse(201, { id: "up-9", uploadId: "up-9", partSize: 5, status: "open" });
        }
        if (call.method === "PUT") return jsonResponse(200, { partNumber: 1, sha256: "x", size: call.bodyBytes });
        if (call.method === "POST" && call.url.endsWith("/complete")) {
          return jsonResponse(201, { status: "stored", id: "r1" });
        }
        return jsonResponse(404, { code: "not_found", detail: "Not found." });
      }),
    });
    const bytes = new TextEncoder().encode("0123456789ABC"); // 13 bytes → 3 parts of 5
    const result = await client.uploadAndComplete(ORG, bytes, envelope, { filename: "agent.zip" });
    expect(result["status"]).toBe("stored");
    expect(calls.map((c) => c.method)).toEqual(["POST", "PUT", "PUT", "PUT", "POST"]);
    expect(calls[0]?.url).toBe(`${BASE}/dev/v1/organizations/${ORG}/uploads`);
    expect(JSON.parse(calls[0]?.bodyText ?? "{}")).toEqual({ filename: "agent.zip", totalSize: 13, partSize: 4 * 1024 * 1024 });
    expect(calls[1]?.url).toContain(`/uploads/up-9/parts/1`);
    expect(calls[3]?.url).toContain(`/uploads/up-9/parts/3`);
    expect(calls[1]?.bodyBytes).toBe(5);
    expect(calls[3]?.bodyBytes).toBe(3);
    expect(calls[4]?.url).toContain(`/uploads/up-9/complete`);
    expect(JSON.parse(calls[4]?.bodyText ?? "{}")).toEqual({ envelope });
    for (const call of calls) expect(call.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
  });

  it("createPreviewToken, listEvalSuites, runEvalSuite hit their org paths", async () => {
    const calls: RecordedCall[] = [];
    const client = new AgentStoreDevClient({
      baseUrl: BASE,
      token: TOKEN,
      fetchFn: fakeFetch(calls, (call) => {
        if (call.url.includes("/preview-tokens")) return jsonResponse(201, { id: "p1", token: "tok", expiresAt: "t" });
        if (call.url.endsWith("/eval-suites")) return jsonResponse(200, { items: [{ id: "s1", slug: "core" }] });
        if (call.url.includes("/eval-runs")) return jsonResponse(201, { runId: "e1" });
        return jsonResponse(404, { code: "not_found", detail: "Not found." });
      }),
    });
    await client.createPreviewToken(ORG, "demo-agent", { version: "1.0.0", ttlMinutes: 10 });
    expect(calls[0]?.url).toBe(`${BASE}/dev/v1/organizations/${ORG}/agents/demo-agent/preview-tokens`);
    expect(JSON.parse(calls[0]?.bodyText ?? "{}")).toEqual({ version: "1.0.0", ttlMinutes: 10 });

    const suites = await client.listEvalSuites(ORG);
    expect(suites.items).toHaveLength(1);
    expect(calls[1]?.method).toBe("GET");
    expect(calls[1]?.url).toBe(`${BASE}/dev/v1/organizations/${ORG}/eval-suites`);

    await client.runEvalSuite(ORG, "demo-agent", { suiteSlug: "core" });
    expect(calls[2]?.method).toBe("POST");
    expect(calls[2]?.url).toBe(`${BASE}/dev/v1/organizations/${ORG}/agents/demo-agent/eval-runs`);
    expect(JSON.parse(calls[2]?.bodyText ?? "{}")).toEqual({ suiteSlug: "core" });
  });
});

describe("AgentStoreDevClient errors + redaction", () => {
  it("maps problem+json to PortalClientError preserving status/code, redacting an echoed token", async () => {
    const client = new AgentStoreDevClient({
      baseUrl: BASE,
      token: TOKEN,
      fetchFn: fakeFetch([], () => jsonResponse(404, { code: "not_found", detail: `Organization not found (token ${TOKEN}).` })),
    });
    const err = await client.listReleases(ORG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PortalClientError);
    expect((err as PortalClientError).status).toBe(404);
    expect((err as PortalClientError).code).toBe("not_found");
    expect((err as PortalClientError).message).toContain("Organization not found");
    expect((err as PortalClientError).message).not.toContain(TOKEN);
    expect((err as PortalClientError).message).toContain("[REDACTED]");
  });

  it("omits Authorization entirely when no token is configured, and redacts ask_live_ shapes", async () => {
    const calls: RecordedCall[] = [];
    const client = new AgentStoreDevClient({
      baseUrl: BASE,
      fetchFn: fakeFetch(calls, () => jsonResponse(200, { items: [] })),
    });
    await client.listReleases(ORG);
    expect(calls[0]?.headers["authorization"]).toBeUndefined();
    expect(redactSecret(`Bearer ${TOKEN} and ${TOKEN}`)).not.toContain(TOKEN);
  });

  it("network failures become portal_unreachable PortalClientError without the token", async () => {
    const client = new AgentStoreDevClient({
      baseUrl: BASE,
      token: TOKEN,
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    });
    const err = await client.listReleases(ORG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PortalClientError);
    expect((err as PortalClientError).code).toBe("portal_unreachable");
    expect((err as PortalClientError).message).not.toContain(TOKEN);
  });
});
