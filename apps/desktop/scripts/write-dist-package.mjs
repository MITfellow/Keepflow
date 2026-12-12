/**
 * Writes dist/package.json marking the compiled output as CommonJS.
 *
 * The package itself is `"type": "module"` (apps/desktop/package.json),
 * while the Electron main and the sandboxed preload must load as
 * CommonJS — the sandbox preload loader only supports require(), and
 * CJS is the main-process format Electron accepts unconditionally.
 * TypeScript emits dist/*.js in CommonJS format (tsconfig.build.json);
 * this marker makes Node/Electron interpret them that way. Run as
 * part of `pnpm build` / `pnpm start`, never by hand.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(here, "..", "dist");
mkdirSync(distDir, { recursive: true });
writeFileSync(path.join(distDir, "package.json"), '{"type":"commonjs"}\n', "utf8");
