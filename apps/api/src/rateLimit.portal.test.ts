import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { registerRateLimit } from "./rateLimit.js";

/**
 * Portal rate-limit buckets (D13): org-keyed upload/publish/eval
 * limits plus the per-IP Bearer token-spraying bucket, against the
 * in-memory store forced via `opts.store: "memory"`. Dummy routes
 * mimic the real portal paths; every test builds a fresh app so the
 * per-instance memory store starts empty (the same isolation real
 * suites get under VITEST).
 */
const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const UPLOAD_ID = "33333333-3333-4333-8333-333333333333";

const ENV_KEYS = [
  "PORTAL_UPLOAD_RATE_PER_MIN",
  "PORTAL_PUBLISH_RATE_PER_MIN",
  "PORTAL_EVAL_RATE_PER_MIN",
  "PORTAL_TOKEN_SPRAY_PER_MIN",
] as const;
const ORIGINAL_ENV: Record<string, string | undefined> = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  for (const key of ENV_KEYS) {
    const original = ORIGINAL_ENV[key];
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

async function makeApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerRateLimit(app, undefined, { store: "memory" });
  app.post("/v1/auth/login", async () => ({ ok: true }));
  app.get("/healthz", async () => ({ ok: true }));
  app.post("/dev/v1/organizations/:orgId/uploads", async () => ({ ok: true }));
  app.post(
    "/dev/v1/organizations/:orgId/uploads/:uploadId/complete",
    async () => ({ ok: true }),
  );
  app.post("/dev/v1/organizations/:orgId/releases", async () => ({ ok: true }));
  app.get("/dev/v1/organizations/:orgId/releases", async () => ({ ok: true }));
  app.post("/dev/v1/organizations/:orgId/agents/:slug/eval-runs", async () => ({ ok: true }));
  app.get("/dev/v1/organizations/:orgId/agents/:slug/eval-runs", async () => ({ ok: true }));
  await app.ready();
  return app;
}

async function withApp<T>(run: (app: FastifyInstance) => Promise<T>): Promise<T> {
  const app = await makeApp();
  try {
    return await run(app);
  } finally {
    await app.close();
  }
}

function expectRateLimited(status: number, body: string, retryAfter: unknown): void {
  expect(status).toBe(429);
  expect(JSON.parse(body) as unknown).toMatchObject({ error: { code: "rate_limited" } });
  expect(typeof retryAfter).toBe("string");
  const seconds = Number(retryAfter);
  expect(seconds).toBeGreaterThanOrEqual(1);
  expect(seconds).toBeLessThanOrEqual(60);
}

const uploadUrl = (org: string) => `/dev/v1/organizations/${org}/uploads`;
const completeUrl = (org: string) =>
  `/dev/v1/organizations/${org}/uploads/${UPLOAD_ID}/complete`;
const releasesUrl = (org: string) => `/dev/v1/organizations/${org}/releases`;
const evalRunsUrl = (org: string) =>
  `/dev/v1/organizations/${org}/agents/some-agent/eval-runs`;

describe("portal rate limits (memory store)", () => {
  it("upload bucket: 20/min/org by default, other org unaffected", async () => {
    await withApp(async (app) => {
      for (let i = 0; i < 20; i += 1) {
        const res = await app.inject({ method: "POST", url: uploadUrl(ORG_A), payload: {} });
        expect(res.statusCode, res.body).toBe(200);
      }
      const blocked = await app.inject({ method: "POST", url: uploadUrl(ORG_A), payload: {} });
      expectRateLimited(blocked.statusCode, blocked.body, blocked.headers["retry-after"]);

      const otherOrg = await app.inject({ method: "POST", url: uploadUrl(ORG_B), payload: {} });
      expect(otherOrg.statusCode, otherOrg.body).toBe(200);
    });
  });

  it("publish bucket: releases + uploads-complete share 10/min/org", async () => {
    await withApp(async (app) => {
      for (let i = 0; i < 10; i += 1) {
        const res = await app.inject({ method: "POST", url: releasesUrl(ORG_A), payload: {} });
        expect(res.statusCode, res.body).toBe(200);
      }
      const complete = await app.inject({ method: "POST", url: completeUrl(ORG_A), payload: {} });
      expectRateLimited(complete.statusCode, complete.body, complete.headers["retry-after"]);
      const releases = await app.inject({ method: "POST", url: releasesUrl(ORG_A), payload: {} });
      expectRateLimited(releases.statusCode, releases.body, releases.headers["retry-after"]);

      const otherOrg = await app.inject({ method: "POST", url: completeUrl(ORG_B), payload: {} });
      expect(otherOrg.statusCode, otherOrg.body).toBe(200);
    });
  });

  it("eval bucket: 6/min/org POST-only, other org unaffected", async () => {
    await withApp(async (app) => {
      for (let i = 0; i < 6; i += 1) {
        const res = await app.inject({ method: "POST", url: evalRunsUrl(ORG_A), payload: {} });
        expect(res.statusCode, res.body).toBe(200);
      }
      const blocked = await app.inject({ method: "POST", url: evalRunsUrl(ORG_A), payload: {} });
      expectRateLimited(blocked.statusCode, blocked.body, blocked.headers["retry-after"]);

      const otherOrg = await app.inject({ method: "POST", url: evalRunsUrl(ORG_B), payload: {} });
      expect(otherOrg.statusCode, otherOrg.body).toBe(200);

      // GET on the same path is not an eval-run creation: never throttled.
      for (let i = 0; i < 3; i += 1) {
        const res = await app.inject({ method: "GET", url: evalRunsUrl(ORG_A) });
        expect(res.statusCode, res.body).toBe(200);
      }
    });
  });

  it("auth bucket unchanged at 10/min and independent of portal buckets", async () => {
    await withApp(async (app) => {
      // Exhaust the eval bucket first; auth must stay untouched.
      for (let i = 0; i < 7; i += 1) {
        await app.inject({ method: "POST", url: evalRunsUrl(ORG_A), payload: {} });
      }
      for (let i = 0; i < 10; i += 1) {
        const res = await app.inject({
          method: "POST",
          url: "/v1/auth/login",
          payload: { email: "x@example.invalid", password: "whatever123" },
        });
        expect(res.statusCode, res.body).toBe(200);
      }
      const blocked = await app.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: { email: "x@example.invalid", password: "whatever123" },
      });
      expectRateLimited(blocked.statusCode, blocked.body, blocked.headers["retry-after"]);
      expect(JSON.parse(blocked.body) as unknown).toMatchObject({
        error: { code: "rate_limited", message: "Too many sign-in attempts. Wait a minute and try again." },
      });
    });
  });

  it("token-spray bucket: 30/min/IP on Bearer /dev/v1/* requests only", async () => {
    await withApp(async (app) => {
      for (let i = 0; i < 30; i += 1) {
        const res = await app.inject({
          method: "GET",
          url: releasesUrl(ORG_A),
          headers: { authorization: "Bearer invalid-token" },
        });
        expect(res.statusCode, res.body).toBe(200);
      }
      const blocked = await app.inject({
        method: "GET",
        url: releasesUrl(ORG_A),
        headers: { authorization: "Bearer invalid-token" },
      });
      expectRateLimited(blocked.statusCode, blocked.body, blocked.headers["retry-after"]);

      // No Bearer header: not a spraying attempt, still served.
      const noBearer = await app.inject({ method: "GET", url: releasesUrl(ORG_A) });
      expect(noBearer.statusCode, noBearer.body).toBe(200);
    });

    await withApp(async (app) => {
      // Bearer headers outside /dev/v1/ are never spray-counted.
      for (let i = 0; i < 35; i += 1) {
        const res = await app.inject({
          method: "GET",
          url: "/healthz",
          headers: { authorization: "Bearer invalid-token" },
        });
        expect(res.statusCode, res.body).toBe(200);
      }
    });
  });

  it("env overrides shrink each portal bucket", async () => {
    process.env.PORTAL_UPLOAD_RATE_PER_MIN = "2";
    await withApp(async (app) => {
      expect(
        (await app.inject({ method: "POST", url: uploadUrl(ORG_A), payload: {} })).statusCode,
      ).toBe(200);
      // Query strings do not dodge the bucket.
      expect(
        (await app.inject({ method: "POST", url: `${uploadUrl(ORG_A)}?probe=1`, payload: {} }))
          .statusCode,
      ).toBe(200);
      const blocked = await app.inject({ method: "POST", url: uploadUrl(ORG_A), payload: {} });
      expectRateLimited(blocked.statusCode, blocked.body, blocked.headers["retry-after"]);
    });

    process.env.PORTAL_PUBLISH_RATE_PER_MIN = "2";
    await withApp(async (app) => {
      for (let i = 0; i < 2; i += 1) {
        const res = await app.inject({ method: "POST", url: releasesUrl(ORG_A), payload: {} });
        expect(res.statusCode, res.body).toBe(200);
      }
      const blocked = await app.inject({ method: "POST", url: completeUrl(ORG_A), payload: {} });
      expectRateLimited(blocked.statusCode, blocked.body, blocked.headers["retry-after"]);
    });

    process.env.PORTAL_EVAL_RATE_PER_MIN = "2";
    await withApp(async (app) => {
      for (let i = 0; i < 2; i += 1) {
        const res = await app.inject({ method: "POST", url: evalRunsUrl(ORG_A), payload: {} });
        expect(res.statusCode, res.body).toBe(200);
      }
      const blocked = await app.inject({ method: "POST", url: evalRunsUrl(ORG_A), payload: {} });
      expectRateLimited(blocked.statusCode, blocked.body, blocked.headers["retry-after"]);
    });

    process.env.PORTAL_TOKEN_SPRAY_PER_MIN = "2";
    await withApp(async (app) => {
      for (let i = 0; i < 2; i += 1) {
        const res = await app.inject({
          method: "GET",
          url: releasesUrl(ORG_A),
          headers: { authorization: "Bearer invalid-token" },
        });
        expect(res.statusCode, res.body).toBe(200);
      }
      const blocked = await app.inject({
        method: "GET",
        url: releasesUrl(ORG_A),
        headers: { authorization: "Bearer invalid-token" },
      });
      expectRateLimited(blocked.statusCode, blocked.body, blocked.headers["retry-after"]);
    });
  });

  it("invalid env values fall back to the default limit", async () => {
    await withApp(async (app) => {
      for (const bogus of ["bogus", "0", "-4", "2.5", ""]) {
        process.env.PORTAL_UPLOAD_RATE_PER_MIN = bogus;
        const res = await app.inject({ method: "POST", url: uploadUrl(ORG_A), payload: {} });
        expect(res.statusCode, `env=${JSON.stringify(bogus)}: ${res.body}`).toBe(200);
      }
    });
  });

  it("non-UUID org segments fall back to the shared per-IP portal bucket", async () => {
    process.env.PORTAL_UPLOAD_RATE_PER_MIN = "2";
    await withApp(async (app) => {
      for (const org of ["not-a-uuid", "also-bogus"]) {
        const res = await app.inject({ method: "POST", url: uploadUrl(org), payload: {} });
        expect(res.statusCode, res.body).toBe(200);
      }
      // A third distinct bogus segment shares the IP fallback bucket.
      const blocked = await app.inject({ method: "POST", url: uploadUrl("third-bogus"), payload: {} });
      expectRateLimited(blocked.statusCode, blocked.body, blocked.headers["retry-after"]);

      // A real UUID org keeps its own bucket.
      const valid = await app.inject({ method: "POST", url: uploadUrl(ORG_A), payload: {} });
      expect(valid.statusCode, valid.body).toBe(200);
    });
  });
});
