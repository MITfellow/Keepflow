import type { NextConfig } from "next";

/**
 * Developer Portal is a server app (org-scoped routing, auth landing in D1 —
 * docs/portal/11-ux.md §3), so it uses the apps/web server mode, NOT the
 * marketing static export (`output: "export"`).
 */
const config: NextConfig = {
  reactStrictMode: true,
  // @agentstore/ui is source-first (packages/ui/src/*.tsx); Next must
  // transpile it like app code. See packages/ui/package.json exports.
  transpilePackages: ["@agentstore/ui"],
};

export default config;
