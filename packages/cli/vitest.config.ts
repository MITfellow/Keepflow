import { fileURLToPath } from "node:url";

// Plain-object config (no vitest/config import) so this file typechecks
// and loads before `pnpm install` links this package's devDependencies.
// Workspace packages export their TypeScript sources; aliases resolve
// the same files tsconfig `paths` points at (runtime-host pattern).
const src = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));

export default {
  resolve: {
    alias: [
      { find: /^@agentstore\/agent$/, replacement: src("../../packages/sdk-ts/src/index.ts") },
      { find: /^@agentstore\/runtime-host$/, replacement: src("../../services/runtime-host/src/index.ts") },
      { find: /^@agentstore\/arp-spec\/canonical$/, replacement: src("../../packages/arp-spec/src/canonical.ts") },
      { find: /^@agentstore\/arp-spec\/prng$/, replacement: src("../../packages/arp-spec/src/prng.ts") },
      { find: /^@agentstore\/arp-spec$/, replacement: src("../../packages/arp-spec/src/index.ts") },
    ],
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000,
  },
};
