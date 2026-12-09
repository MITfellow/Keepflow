import type { FastifyInstance } from "fastify";
import { and, count, eq, lt } from "drizzle-orm";
import { getDb } from "./db/client.js";
import { rateLimitHits } from "./db/schema.js";

/**
 * Credential rate limiting (M13, extended D1): per-IP sliding 60s
 * window, 10 attempts max → 429 + Retry-After. Two independent
 * buckets: `auth:` for /v1/auth/* credential endpoints and `2fa:` for
 * token-guessing surfaces (/dev/v1/me/two-factor/* token entry and
 * /dev/v1/invitations/accept bearer-token redemption), so guessing
 * one factor cannot lock out the other and vice versa.
 * Store: PostgreSQL when DATABASE_URL is configured (shared across
 * processes; the bucket prefix is stored in the ip column), in-memory
 * otherwise (single-process dev/tests).
 */
const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 10;

function bucketFor(url: string): "auth" | "2fa" | null {
  if (url.startsWith("/v1/auth/")) return "auth";
  if (url.startsWith("/dev/v1/me/two-factor/") || url === "/dev/v1/invitations/accept") {
    return "2fa";
  }
  return null;
}

export function registerRateLimit(
  app: FastifyInstance,
  databaseUrl?: string,
  opts: { store?: "db" | "memory" } = {},
): void {
  const memory = new Map<string, number[]>();
  // Vitest runs many suites from one IP in the same minute; the shared
  // DB store would throttle legitimate test signups. Tests use the
  // in-memory path (per-app) unless they force the DB store.
  const useDb =
    opts.store === "db" ||
    (opts.store === undefined && Boolean(databaseUrl) && !process.env.VITEST);

  app.addHook("onRequest", async (req, reply) => {
    const url = req.url.split("?")[0] ?? "";
    const bucket = bucketFor(url);
    if (!bucket) return;

    const now = Date.now();
    const ip = `${bucket}:${req.ip || "unknown"}`;
    let attempts: number;
    let oldest: number;
    let blocked = false;

    const db = useDb && databaseUrl ? getDb(databaseUrl) : null;
    if (db) {
      const cutoff = new Date(now - WINDOW_MS);
      await db
        .delete(rateLimitHits)
        .where(and(eq(rateLimitHits.ip, ip), lt(rateLimitHits.createdAt, cutoff)));
      const before = await db
        .select({ n: count() })
        .from(rateLimitHits)
        .where(eq(rateLimitHits.ip, ip));
      attempts = before[0]?.n ?? 0;
      if (attempts >= MAX_ATTEMPTS) {
        blocked = true;
      } else {
        await db.insert(rateLimitHits).values({ ip });
        attempts += 1;
      }
      const oldestRows = await db
        .select({ createdAt: rateLimitHits.createdAt })
        .from(rateLimitHits)
        .where(eq(rateLimitHits.ip, ip))
        .orderBy(rateLimitHits.createdAt)
        .limit(1);
      oldest = oldestRows[0]?.createdAt.getTime() ?? now;
    } else {
      const stamps = (memory.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
      // Blocked attempts are NOT recorded (no lockout extension).
      if (stamps.length >= MAX_ATTEMPTS) {
        blocked = true;
        attempts = stamps.length;
        oldest = stamps[0] ?? now;
        memory.set(ip, stamps);
      } else {
        stamps.push(now);
        memory.set(ip, stamps);
        attempts = stamps.length;
        oldest = stamps[0] ?? now;
      }
    }

    if (blocked) {
      const retryAfter = Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
      reply
        .status(429)
        .header("retry-after", String(retryAfter))
        .send({
          error: {
            code: "rate_limited",
            message:
              bucket === "2fa"
                ? "Too many verification attempts. Wait a minute and try again."
                : "Too many sign-in attempts. Wait a minute and try again.",
          },
        });
      return;
    }
    return;
  });
}
