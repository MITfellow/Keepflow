import { describe, expect, it } from "vitest";
import { buildApp, configFromEnv } from "./index.js";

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
});
