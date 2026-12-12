/**
 * desktopDetect probe tests.
 *
 * This package has no vitest dependency and the task forbids new
 * dependencies, so this file uses the Node built-in test runner
 * (`node --test tests/desktopDetect.test.ts`, Node >= 22.18 type
 * stripping) — the same pattern as packages/contracts. It lives in
 * `tests/` and is excluded from the app tsconfig so the package
 * typecheck stays limited to shipped sources. All fetch behaviour is
 * an injected fake: no network, no Local Core required.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  probeLocalCore,
  LOCAL_CORE_HEALTH_URL,
  type LocalCoreFetchFn,
} from "../src/lib/desktopDetect.ts";

interface FakeCall {
  url: string;
  signal?: AbortSignal;
}

function okResponse(body: unknown): {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
} {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
  };
}

describe("probeLocalCore hostname gate", () => {
  it("non-localhost hostname: no fetch call, available false", async () => {
    let calls = 0;
    const fetchFn: LocalCoreFetchFn = () => {
      calls += 1;
      return Promise.resolve(
        okResponse({ status: "ok", service: "local-core", version: "0.1.0" }),
      );
    };
    const result = await probeLocalCore(800, {
      fetchFn,
      hostname: "developers.agentstore.example",
    });
    assert.deepEqual(result, { available: false });
    assert.equal(calls, 0);
  });

  it("lookalike hostname (localhost.evil.example): no fetch call", async () => {
    let calls = 0;
    const fetchFn: LocalCoreFetchFn = () => {
      calls += 1;
      return Promise.resolve(
        okResponse({ status: "ok", service: "local-core" }),
      );
    };
    const result = await probeLocalCore(800, {
      fetchFn,
      hostname: "localhost.evil.example",
    });
    assert.deepEqual(result, { available: false });
    assert.equal(calls, 0);
  });

  it("no window hostname (server context): no fetch call", async () => {
    let calls = 0;
    const fetchFn: LocalCoreFetchFn = () => {
      calls += 1;
      return Promise.resolve(
        okResponse({ status: "ok", service: "local-core" }),
      );
    };
    // Node test runtime has no window, so the default hostname is "".
    const result = await probeLocalCore(800, { fetchFn });
    assert.deepEqual(result, { available: false });
    assert.equal(calls, 0);
  });
});

describe("probeLocalCore health contract", () => {
  it("ok shape on localhost: available true with version, health URL + AbortSignal passed", async () => {
    const seen: FakeCall[] = [];
    const fetchFn: LocalCoreFetchFn = (url, init) => {
      seen.push({ url, signal: init?.signal });
      return Promise.resolve(
        okResponse({
          status: "ok",
          service: "local-core",
          version: "0.1.0",
          uptimeMs: 1234,
        }),
      );
    };
    const result = await probeLocalCore(800, {
      fetchFn,
      hostname: "localhost",
    });
    assert.deepEqual(result, { available: true, version: "0.1.0" });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, "http://127.0.0.1:4317/v1/health");
    assert.equal(seen[0]?.url, LOCAL_CORE_HEALTH_URL);
    assert.ok(seen[0]?.signal instanceof AbortSignal);
  });

  it("ok shape on 127.0.0.1 without version: available true, no version key", async () => {
    const fetchFn: LocalCoreFetchFn = () =>
      Promise.resolve(okResponse({ status: "ok", service: "local-core" }));
    const result = await probeLocalCore(800, {
      fetchFn,
      hostname: "127.0.0.1",
    });
    assert.deepEqual(result, { available: true });
  });

  it("bad shape (wrong service): available false", async () => {
    const fetchFn: LocalCoreFetchFn = () =>
      Promise.resolve(
        okResponse({ status: "ok", service: "something-else", version: "9" }),
      );
    const result = await probeLocalCore(800, {
      fetchFn,
      hostname: "localhost",
    });
    assert.deepEqual(result, { available: false });
  });

  it("bad shape (status not ok): available false", async () => {
    const fetchFn: LocalCoreFetchFn = () =>
      Promise.resolve(
        okResponse({ status: "degraded", service: "local-core" }),
      );
    const result = await probeLocalCore(800, {
      fetchFn,
      hostname: "localhost",
    });
    assert.deepEqual(result, { available: false });
  });

  it("non-2xx response: available false even with ok-shaped body", async () => {
    const fetchFn: LocalCoreFetchFn = () =>
      Promise.resolve({
        ok: false,
        status: 503,
        json: () =>
          Promise.resolve({ status: "ok", service: "local-core" }),
      });
    const result = await probeLocalCore(800, {
      fetchFn,
      hostname: "localhost",
    });
    assert.deepEqual(result, { available: false });
  });

  it("unparsable JSON body: available false, never throws", async () => {
    const fetchFn: LocalCoreFetchFn = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError("Unexpected token")),
      });
    const result = await probeLocalCore(800, {
      fetchFn,
      hostname: "localhost",
    });
    assert.deepEqual(result, { available: false });
  });
});

describe("probeLocalCore failure paths", () => {
  it("unreachable (fetch rejects): available false, never throws", async () => {
    const fetchFn: LocalCoreFetchFn = () =>
      Promise.reject(new TypeError("fetch failed"));
    const result = await probeLocalCore(800, {
      fetchFn,
      hostname: "localhost",
    });
    assert.deepEqual(result, { available: false });
  });

  it("timeout (fetch hangs until abort): available false, never throws", async () => {
    const fetchFn: LocalCoreFetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("The operation was aborted", "AbortError"));
          },
          { once: true },
        );
      });
    const result = await probeLocalCore(20, {
      fetchFn,
      hostname: "localhost",
    });
    assert.deepEqual(result, { available: false });
  });
});
