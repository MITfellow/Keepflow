import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Plain-object config (no `vitest/config` import) so the pre-install local
// run via the apps/api vitest binary works before pnpm links this package;
// vitest accepts a plain default export identically. Workspace sources are
// imported relatively (arp-spec does not export ./simulator; SDK tests use
// the same precedent). Aliases below only cover the pre-install run: when
// packages/test-ts/node_modules exists (post-install) no alias is added.
const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const alias: Array<{ find: RegExp; replacement: string }> = [];
if (!existsSync(here("node_modules/vitest"))) {
  const apiVitest = here("../../apps/api/node_modules/vitest/dist/index.js");
  if (existsSync(apiVitest)) alias.push({ find: /^vitest$/, replacement: apiVitest });
}
if (!existsSync(here("node_modules/zod"))) {
  const sdkZod = here("../sdk-ts/node_modules/zod/index.js");
  if (existsSync(sdkZod)) alias.push({ find: /^zod$/, replacement: sdkZod });
}

export default {
  resolve: { alias },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 120000,
  },
};
