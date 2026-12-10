import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ["@agentstore/contracts", "@agentstore/agent-ui", "@agentstore/ui", "@agentstore/arp-spec"],
  experimental: {
    optimizePackageImports: [
      "phosphor-react",
      "framer-motion",
      "@radix-ui/react-dialog",
      "@radix-ui/react-dropdown-menu",
      "@radix-ui/react-slider",
      "@radix-ui/react-switch",
      "@radix-ui/react-tabs",
      "@radix-ui/react-tooltip",
      "@radix-ui/react-popover",
    ],
  },
  webpack: (config, { isServer }) => {
    if (isServer) {
      // msw/browser is client-only ("node": null in its exports); the
      // worker is dynamically imported in the browser only (MockProvider).
      config.resolve = config.resolve ?? {};
      config.resolve.alias = {
        ...(typeof config.resolve.alias === "object" ? config.resolve.alias : {}),
        "msw/browser": false,
      };
    }
    return config;
  },
};

export default withNextIntl(nextConfig);
