import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

// The workspace link for @agentstore/arp-spec lands when the coordinator
// adds services/* to pnpm-workspace.yaml and runs install. Until then these
// aliases resolve the same files tsconfig `paths` points at, so tests run
// against the real arp-spec sources with no duplicate implementation.
const arpSpec = (rel: string): string => fileURLToPath(new URL(`../../packages/arp-spec/src/${rel}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@agentstore\/arp-spec\/canonical$/, replacement: arpSpec("canonical.ts") },
      { find: /^@agentstore\/arp-spec\/prng$/, replacement: arpSpec("prng.ts") },
      { find: /^@agentstore\/arp-spec$/, replacement: arpSpec("index.ts") },
    ],
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Serial files: suites share one live PostgreSQL and the global
    // setup applies idempotent DDL per file — parallel files deadlock
    // on concurrent DDL (observed in full-gate runs, D13 polish batch).
    fileParallelism: false,
    // Applies runtime-host migrations 0001-0004 idempotently when
    // DATABASE_URL is set (fresh-DB self-sufficiency, D13 fresh clone).
    setupFiles: ["test/setup.ts"],
  },
});
