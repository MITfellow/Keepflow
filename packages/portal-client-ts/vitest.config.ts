// Plain-object config (no vitest/config import) so this file typechecks
// and loads before `pnpm install` links this package's devDependencies
// (same pattern as packages/cli/vitest.config.ts).
export default {
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 20000,
  },
};
