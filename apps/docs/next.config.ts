import type { NextConfig } from "next";

/** Static export: deployed as-is by Render (see ../../render.yaml). */
const config: NextConfig = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
};

export default config;
