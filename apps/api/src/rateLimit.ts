import type { FastifyInstance } from "fastify";

/**
 * Auth rate limiting (M13): per-IP token bucket over a sliding 60s
 * window for credential endpoints (signup/login). In-memory by design
 * for the single-process deployment; a shared store replaces it when
 * the API scales horizontally (documented in the security review).
 * Returns 429 with the standard envelope and Retry-After.
 */
const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 10;

export function registerRateLimit(app: FastifyInstance): void {
  const hits = new Map<string, number[]>();

  app.addHook("onRequest", async (req, reply) => {
    const url = req.url.split("?")[0] ?? "";
    if (!url.startsWith("/v1/auth/")) return;

    const now = Date.now();
    const ip = req.ip || "unknown";
    const stamps = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
    stamps.push(now);
    hits.set(ip, stamps);

    if (stamps.length > MAX_ATTEMPTS) {
      const oldest = stamps[0] ?? now;
      const retryAfter = Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
      reply
        .status(429)
        .header("retry-after", String(retryAfter))
        .send({
          error: {
            code: "rate_limited",
            message: "Too many sign-in attempts. Wait a minute and try again.",
          },
        });
      return;
    }
    return;
  });
}
