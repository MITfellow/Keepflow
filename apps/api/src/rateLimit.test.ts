import { afterAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "./index.js";
import { closeDb, getDb } from "./db/client.js";
import { rateLimitHits } from "./db/schema.js";

/** Auth rate limiting (M13): credential endpoints are IP-throttled. */
describe("auth rate limiting", () => {
  it("429s after 10 auth attempts from one IP within a minute", async () => {
    const app = buildApp(configFromEnv({}));
    try {
      let lastStatus = 0;
      for (let i = 0; i < 11; i += 1) {
        const res = await app.inject({
          method: "POST",
          url: "/v1/auth/login",
          payload: { email: "x@example.invalid", password: "whatever123" },
        });
        lastStatus = res.statusCode;
        if (i === 10) {
          expect(lastStatus).toBe(429);
          expect(res.json()).toMatchObject({ error: { code: "rate_limited" } });
          expect(res.headers["retry-after"]).toBeTruthy();
        } else {
          expect(lastStatus).not.toBe(429);
        }
      }
    } finally {
      await app.close();
    }
  });

  it("non-auth routes are not throttled by the auth limiter", async () => {
    const app = buildApp(configFromEnv({}));
    try {
      for (let i = 0; i < 12; i += 1) {
        const res = await app.inject({ method: "GET", url: "/healthz" });
        expect(res.statusCode).toBe(200);
      }
    } finally {
      await app.close();
    }
  });

  it("two-factor token entry has its own 10/min bucket (D1)", async () => {
    const app = buildApp(configFromEnv({}));
    try {
      // No database configured: the route itself 404s, but the limiter
      // (onRequest) must still throttle repeated token guesses, and
      // independently of the auth bucket.
      for (let i = 0; i < 11; i += 1) {
        const res = await app.inject({
          method: "POST",
          url: "/dev/v1/me/two-factor/verify",
          payload: { token: "000000" },
        });
        if (i === 10) {
          expect(res.statusCode).toBe(429);
          expect(res.json()).toMatchObject({ error: { code: "rate_limited" } });
        } else {
          expect(res.statusCode).not.toBe(429);
        }
      }
      // Auth bucket untouched by the 2FA attempts above.
      const auth = await app.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: { email: "x@example.invalid", password: "whatever123" },
      });
      expect(auth.statusCode).not.toBe(429);
    } finally {
      await app.close();
    }
  });
});

/** Shared-store proof (M13): a second process instance inherits the limit. */
const dbUrl = process.env.DATABASE_URL;
const describeDb = dbUrl ? describe : describe.skip;

describeDb("auth rate limiting (shared DB store)", () => {
  afterAll(async () => {
    const db = getDb(dbUrl);
    if (db) {
      await db
        .delete(rateLimitHits)
        .where(inArray(rateLimitHits.ip, ["127.0.0.1", "auth:127.0.0.1", "2fa:127.0.0.1"]));
    }
    await closeDb();
  });

  it("limit carries across app instances via PostgreSQL", async () => {
    const config = { ...configFromEnv({ DATABASE_URL: dbUrl }), rateLimitStore: "db" as const };
    const app1 = buildApp(config);
    const app2 = buildApp(config);
    try {
      for (let i = 0; i < 6; i += 1) {
        await app1.inject({
          method: "POST",
          url: "/v1/auth/login",
          payload: { email: "x@example.invalid", password: "whatever123" },
        });
      }
      let last = 0;
      for (let i = 0; i < 6; i += 1) {
        const res = await app2.inject({
          method: "POST",
          url: "/v1/auth/login",
          payload: { email: "x@example.invalid", password: "whatever123" },
        });
        last = res.statusCode;
      }
      // 6 (app1) + 6 (app2) = 12 attempts; attempts 11–12 must be 429
      // even though app2's own memory never saw the first six.
      expect(last).toBe(429);
    } finally {
      await app1.close();
      await app2.close();
    }
  });
});
