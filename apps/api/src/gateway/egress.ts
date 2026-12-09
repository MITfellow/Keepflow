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
    return false;
  }
  return false;
}

export async function assertPublicHttpsUrl(
  urlStr: string,
  resolve: Resolver = defaultResolver,
): Promise<URL> {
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
    return url;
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
  return url;
}
