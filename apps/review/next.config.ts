import type { NextConfig } from "next";

/**
 * Review Console (internal only).
 *
 * Server mode — deliberately NOT a static export like apps/marketing:
 * from D6 the console needs per-reviewer server-side authorization on
 * every call, so pages must not be prerendered to static files. Mirrors
 * apps/web's next.config (reactStrictMode) and adds internal-only
 * response headers; apps/web sets none today, and this internal app
 * must never be indexed or framed.
 *
 * CSP note: `unsafe-inline`/`unsafe-eval` are required by the Next.js
 * server runtime (flight payloads, dev HMR) in this D0 shell. Tighten
 * with nonces in D6 when the first /dev/v1 calls land.
 */
const config: NextConfig = {
  reactStrictMode: true,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
          },
        ],
      },
    ];
  },
};

export default config;
