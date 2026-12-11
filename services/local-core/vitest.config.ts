import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Serial files: suites bind ephemeral loopback ports and share no
    // state, but serial execution keeps failure output deterministic
    // (mirrors the runtime-host serial-file convention).
    fileParallelism: false,
  },
});
