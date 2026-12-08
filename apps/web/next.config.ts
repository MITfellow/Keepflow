import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

const nextConfig: NextConfig = {
  reactStrictMode: true,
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
