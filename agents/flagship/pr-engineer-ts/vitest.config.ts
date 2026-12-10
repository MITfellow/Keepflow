// Pre-install note: this package has no `pnpm install` yet, so its
// node_modules contains junctions to the workspace packages (the same
// layout pnpm would create). After `pnpm install`, replace junctions
// with the real install; this config stays valid either way.
export default {
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 20000,
  },
};
