import type { FastifyInstance } from "fastify";
import { and, count, eq, lt } from "drizzle-orm";
import { getDb } from "./db/client.js";
import { rateLimitHits } from "./db/schema.js";

/**
 * Rate limiting (M13 credential buckets, extended D1 + D13 portal
 * hardening): per-key sliding 60s window → 429 + Retry-After.
 *
 * Bucket table (limit is attempts per 60s window):
 *
 * | Bucket          | Limit | Key                                | Applies to |
 * | --------------- | ----- | ---------------------------------- | ---------- |
 * | `auth:`         | 10/IP | `auth:<ip>`                        | `/v1/auth/*` credential endpoints (unchanged) |
 * | `2fa:`          | 10/IP | `2fa:<ip>`                         | `/dev/v1/me/two-factor/*` + `/dev/v1/invitations/accept` (unchanged) |
 * | portal upload   | 20/org| `portal:upload:<orgId>`            | POST `/dev/v1/organizations/:orgId/uploads` |
 * | portal publish  | 10/org| `portal:publish:<orgId>`           | POST `.../uploads/:uploadId/complete`, POST `.../releases` |
 * | portal eval     | 6/org | `portal:eval:<orgId>`              | POST `.../agents/:slug/eval-runs` |
 * | token spraying  | 30/IP | `tokenspray:<ip>`                  | any `/dev/v1/*` request carrying a Bearer header |
 *
 * Org-scoped portal limits are env-tunable (`PORTAL_UPLOAD_RATE_PER_MIN`,
 * `PORTAL_PUBLISH_RATE_PER_MIN`, `PORTAL_EVAL_RATE_PER_MIN`,
 * `PORTAL_TOKEN_SPRAY_PER_MIN`); a value that is not a positive integer
 * falls back to the default above. The org id is taken from the URL
 * path (`/dev/v1/organizations/<orgId>/...`); when it is missing from
 * the path or is not a UUID, the bucket falls back to the caller IP
 * (`portal:<kind>:ip:<ip>`) so malformed paths still throttle. UUIDs
 * are lower-cased in the key so case variants share one bucket.
 *
 * A request can count toward two buckets at once (its portal/primary
 * bucket plus, for Bearer requests on `/dev/v1/*`, the token-spraying
 * bucket). All applicable buckets are checked before any is recorded:
 * if any bucket is at its limit the request is rejected and the
 * attempt is recorded in NO bucket (no lockout extension). Valid
 * Bearer tokens count toward the spraying bucket too — the onRequest
 * hook cannot know token validity cheaply, and 30/min/IP is generous
 * for legitimate CI clients while still capping spraying.
 *
 * Thresholds stay above existing suite usage per org per app instance
 * (devEvals makes ~4 eval-run POSTs, devReleases a handful of upload
 * creates/completes): under VITEST the memory store is per-app-instance
 * and suites build fresh apps, so there is no cross-suite throttling.
 *
 * Store: PostgreSQL when DATABASE_URL is configured (shared across
 * processes; the bucket prefix is stored in the ip column of
 * rate_limit_hits), in-memory otherwise (single-process dev/tests).
 */
const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 10;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORG_PREFIX_RE = /^\/dev\/v1\/organizations\/([^/]+)\//;
const PORTAL_UPLOAD_RE = /^\/dev\/v1\/organizations\/[^/]+\/uploads$/;
const PORTAL_PUBLISH_COMPLETE_RE =
  /^\/dev\/v1\/organizations\/[^/]+\/uploads\/[^/]+\/complete$/;
const PORTAL_PUBLISH_RELEASES_RE = /^\/dev\/v1\/organizations\/[^/]+\/releases$/;
const PORTAL_EVAL_RE = /^\/dev\/v1\/organizations\/[^/]+\/agents\/[^/]+\/eval-runs$/;
// Case-insensitive like devTokenAuth's bearer extraction: a lower-case
// "bearer …" is still a token-guessing attempt against /dev/v1/*.
const BEARER_SPRAY_RE = /^Bearer[ \t]+[^ \t]/i;

type BucketKind = "auth" | "2fa" | "portal-upload" | "portal-publish" | "portal-eval" | "tokenspray";
type PortalKind = "upload" | "publish" | "eval";

interface BucketSpec {
  kind: BucketKind;
  key: string;
  limit: number;
}

interface BucketCheck extends BucketSpec {
  blocked: boolean;
  oldest: number;
}

/** Positive-integer env override; anything else yields the default. */
function positiveIntFromEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function portalLimit(kind: PortalKind): number {
  switch (kind) {
    case "upload":
      return positiveIntFromEnv(process.env.PORTAL_UPLOAD_RATE_PER_MIN, 20);
    case "publish":
      return positiveIntFromEnv(process.env.PORTAL_PUBLISH_RATE_PER_MIN, 10);
    case "eval":
      return positiveIntFromEnv(process.env.PORTAL_EVAL_RATE_PER_MIN, 6);
  }
}

function portalKindFor(method: string, url: string): PortalKind | null {
  if (method.toUpperCase() !== "POST") return null;
  if (PORTAL_UPLOAD_RE.test(url)) return "upload";
  if (PORTAL_PUBLISH_COMPLETE_RE.test(url) || PORTAL_PUBLISH_RELEASES_RE.test(url)) {
    return "publish";
  }
  if (PORTAL_EVAL_RE.test(url)) return "eval";
  return null;
}

function messageFor(kind: BucketKind): string {
  switch (kind) {
    case "2fa":
      return "Too many verification attempts. Wait a minute and try again.";
    case "auth":
      return "Too many sign-in attempts. Wait a minute and try again.";
    case "portal-upload":
      return "Too many upload attempts for this organization. Wait a minute and try again.";
    case "portal-publish":
      return "Too many publish attempts for this organization. Wait a minute and try again.";
    case "portal-eval":
      return "Too many evaluation runs for this organization. Wait a minute and try again.";
    case "tokenspray":
      return "Too many authentication attempts. Wait a minute and try again.";
  }
}

function resolveBuckets(input: {
  method: string;
  url: string;
  ip: string;
  authorization: string | string[] | undefined;
}): BucketSpec[] {
  const { method, url, ip } = input;
  const specs: BucketSpec[] = [];

  if (url.startsWith("/v1/auth/")) {
    specs.push({ kind: "auth", key: `auth:${ip}`, limit: MAX_ATTEMPTS });
  } else if (
    url.startsWith("/dev/v1/me/two-factor/") ||
    url === "/dev/v1/invitations/accept"
  ) {
    specs.push({ kind: "2fa", key: `2fa:${ip}`, limit: MAX_ATTEMPTS });
  } else {
    const portalKind = portalKindFor(method, url);
    if (portalKind) {
      const orgSegment = ORG_PREFIX_RE.exec(url)?.[1];
      const orgValid = orgSegment !== undefined && UUID_RE.test(orgSegment);
      const key = orgValid
        ? `portal:${portalKind}:${orgSegment.toLowerCase()}`
        : `portal:${portalKind}:ip:${ip}`;
      specs.push({
        kind: `portal-${portalKind}` as BucketKind,
        key,
        limit: portalLimit(portalKind),
      });
    }
  }

  if (url.startsWith("/dev/v1/")) {
    const headerValue = Array.isArray(input.authorization)
      ? input.authorization[0]
      : input.authorization;
    if (typeof headerValue === "string" && BEARER_SPRAY_RE.test(headerValue)) {
      specs.push({
        kind: "tokenspray",
        key: `tokenspray:${ip}`,
        limit: positiveIntFromEnv(process.env.PORTAL_TOKEN_SPRAY_PER_MIN, 30),
      });
    }
  }

  return specs;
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
    const specs = resolveBuckets({
      method: req.method,
      url,
      ip: req.ip || "unknown",
      authorization: req.headers.authorization,
    });
    if (specs.length === 0) return;

    const now = Date.now();
    const checks: BucketCheck[] = [];

    const db = useDb && databaseUrl ? getDb(databaseUrl) : null;
    if (db) {
      const cutoff = new Date(now - WINDOW_MS);
      for (const spec of specs) {
        await db
          .delete(rateLimitHits)
          .where(and(eq(rateLimitHits.ip, spec.key), lt(rateLimitHits.createdAt, cutoff)));
        const rows = await db
          .select({ n: count() })
          .from(rateLimitHits)
          .where(eq(rateLimitHits.ip, spec.key));
        const attempts = rows[0]?.n ?? 0;
        const blocked = attempts >= spec.limit;
        let oldest = now;
        if (blocked) {
          const oldestRows = await db
            .select({ createdAt: rateLimitHits.createdAt })
            .from(rateLimitHits)
            .where(eq(rateLimitHits.ip, spec.key))
            .orderBy(rateLimitHits.createdAt)
            .limit(1);
          oldest = oldestRows[0]?.createdAt.getTime() ?? now;
        }
        checks.push({ ...spec, blocked, oldest });
      }
      // Record the attempt in every applicable bucket only when none
      // blocked (blocked attempts are NOT recorded: no lockout extension).
      if (!checks.some((check) => check.blocked)) {
        for (const spec of specs) {
          await db.insert(rateLimitHits).values({ ip: spec.key });
        }
      }
    } else {
      const stamped: Array<BucketCheck & { stamps: number[] }> = specs.map((spec) => {
        const stamps = (memory.get(spec.key) ?? []).filter((t) => now - t < WINDOW_MS);
        return {
          ...spec,
          blocked: stamps.length >= spec.limit,
          oldest: stamps[0] ?? now,
          stamps,
        };
      });
      const anyBlocked = stamped.some((check) => check.blocked);
      for (const check of stamped) {
        if (!anyBlocked) check.stamps.push(now);
        memory.set(check.key, check.stamps);
        const { stamps: _stamps, ...rest } = check;
        checks.push(rest);
      }
    }

    const blockedCheck = checks.find((check) => check.blocked);
    if (blockedCheck) {
      const retryAfter = Math.max(
        1,
        Math.ceil((blockedCheck.oldest + WINDOW_MS - now) / 1000),
      );
      reply
        .status(429)
        .header("retry-after", String(retryAfter))
        .send({
          error: {
            code: "rate_limited",
            message: messageFor(blockedCheck.kind),
          },
        });
      return;
    }
    return;
  });
}
