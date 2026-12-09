import { defineConfig } from "vitest/config";

/** Stryker-only vitest config: kernel policy tests (fast mutant loop). */
export default defineConfig({
  test: {
    include: ["src/kernel/policy.test.ts"],
    environment: "node",
  },
});
