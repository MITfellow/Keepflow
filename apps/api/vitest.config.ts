import { defineConfig } from "vitest/config";

/**
 * Live-DB flow suites share one small PostgreSQL and run serialized
 * (see package.json test script). Setup hooks routinely exceed the 5s
 * vitest default on this dev machine under load; 60s budgets keep the
 * gate deterministic without weakening any assertion.
 */
export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
