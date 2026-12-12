import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Serial files: mirrors the local-core convention (deterministic output).
    fileParallelism: false,
  },
});
