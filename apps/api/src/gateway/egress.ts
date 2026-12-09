import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Egress guard (M6): pre-flight SSRF checks for agent-requested URLs.
 * - https only, no embedded credentials
 * - hostnames resolving to any private/loopback/link-local address are
 *   blocked (metadata-service IPs included)
 * - localhost and .local names blocked outright
 *
 * Honest limit: DNS can change between check and connect (rebinding /
 * TOCTOU). Production egress must pin resolved IPs through the egress
 * proxy (M7 sandbox); this guard is the application-layer first line
 * and is fully unit-tested with an injected resolver.
 */

export type Resolver = (hostname: string) => Promise<string[]>;

const defaultResolver: Resolver = async (hostname) => {
  const rows = await lookup(hostname, { all: true, verbatim: true });
  return rows.map((r) => r.address);
};

export class SsrfError extends Error {
  readonly code = "ssrf_blocked" as const;
  constructor(message: string) {
    super(message);
    this.name = "SsrfError";
  }
}

/** True for loopback/private/link-local/reserved IPv4 ranges. */
export function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // private
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local (incl. cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT shared space
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast/reserved
  return false;
}

export function isPrivateIP(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isPrivateIPv4(ip);
  if (kind === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return true; // fe80::/10
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // fc00::/7 unique local
    const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped?.[1]) return isPrivateIPv4(mapped[1]);
    // Hex-form mapped ::ffff:7f00:1 and NAT64 64:ff9b::/96 embeddings:
    // last 32 bits are the embedded IPv4.
    const embedded = lower.match(/::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/) ??
      lower.match(/^64:ff9b(?::1)?:[0-9a-f]{0,4}:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (embedded?.[1] && embedded?.[2]) {
      const hi = Number.parseInt(embedded[1], 16);
      const lo = Number.parseInt(embedded[2], 16);
      return isPrivateIPv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    }
    return false;
  }
  return false;
}

export async function assertPublicHttpsUrl(
  urlStr: string,
  resolve: Resolver = defaultResolver,
): Promise<URL> {
  const { url } = await resolvePublicHttpsUrl(urlStr, resolve);
  return url;
}

/** Like assertPublicHttpsUrl but also returns the validated addresses. */
export async function resolvePublicHttpsUrl(
  urlStr: string,
  resolve: Resolver = defaultResolver,
): Promise<{ url: URL; addresses: string[] }> {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new SsrfError("URL cannot be parsed.");
  }
  if (url.protocol !== "https:") {
    throw new SsrfError("Only https URLs are allowed for egress.");
  }
  if (url.username || url.password) {
    throw new SsrfError("URLs with embedded credentials are blocked.");
  }
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new SsrfError("Localhost and .local hosts are blocked.");
  }
  if (isIP(host) !== 0) {
    if (isPrivateIP(host)) {
      throw new SsrfError(`Blocked non-public address ${host}.`);
    }
    return { url, addresses: [host] };
  }
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    throw new SsrfError(`Cannot resolve host ${host}.`);
  }
  if (addresses.length === 0) {
    throw new SsrfError(`Cannot resolve host ${host}.`);
  }
  for (const addr of addresses) {
    if (isPrivateIP(addr)) {
      throw new SsrfError(`Host ${host} resolves to a non-public address ${addr}.`);
    }
  }
  return { url, addresses };
}

/**
 * Pinned DNS lookup for https agents (M13): validates via
 * resolvePublicHttpsUrl, then returns a node `lookup` function that
 * always answers with the pre-validated addresses — closing the
 * check→connect rebinding window when used as https `lookup` option
 * (with `servername` set to the original hostname for TLS SNI).
 */
export function pinnedLookup(addresses: string[]): (
  hostname: string,
  options: unknown,
  callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
) => void {
  return (_hostname, _options, callback) => {
    const first = addresses[0] ?? "";
    const family = isIP(first) || 4;
    callback(null, first, family);
  };
}

export interface PinnedFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/**
 * Fetch an https URL through a pinned, pre-validated IP.
 * `request` is injectable for tests; production uses node:https with
 * the pinned lookup + SNI hostname.
 */
export async function fetchPinned(
  urlStr: string,
  init: PinnedFetchInit = {},
  resolve: Resolver = defaultResolver,
  requestFn?: (
    url: URL,
    pinnedIp: string,
    init: PinnedFetchInit,
  ) => Promise<{ status: number; body: string }>,
): Promise<{ status: number; body: string; pinnedIp: string }> {
  const { url, addresses } = await resolvePublicHttpsUrl(urlStr, resolve);
  const pinnedIp = addresses[0] as string;
  if (requestFn) {
    const res = await requestFn(url, pinnedIp, init);
    return { ...res, pinnedIp };
  }
  const { request } = await import("node:https");
  const result = await new Promise<{ status: number; body: string }>((resolvePromise, reject) => {
    let settled = false;
    const fail = (e: Error) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    };
    const req = request(
      {
        protocol: "https:",
        hostname: pinnedIp,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: init.method ?? "GET",
        headers: { ...init.headers, host: url.hostname },
        servername: url.hostname,
        lookup: pinnedLookup(addresses),
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (c: Buffer) => {
          total += c.byteLength;
          if (total > 1_048_576) {
            req.destroy(new Error("response_too_large"));
            fail(new SsrfError("Response exceeds 1 MiB cap."));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          if (!settled) {
            settled = true;
            resolvePromise({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("egress timeout"));
      fail(new SsrfError("Egress request timed out."));
    });
    req.on("error", (e) => fail(e instanceof Error ? e : new Error(String(e))));
    if (init.body) req.write(init.body);
    req.end();
  });
  return { ...result, pinnedIp };
}
