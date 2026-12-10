// Copy Dev Console static assets next to the built output.
// tsc emits JS only; src/console/* must ride along into dist/console/.
import { cpSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../src/console/", import.meta.url));
const dest = fileURLToPath(new URL("../dist/console/", import.meta.url));

if (existsSync(src)) {
  cpSync(src, dest, { recursive: true });
  process.stdout.write(`copy-console: ${src} -> ${dest}\n`);
} else {
  process.stderr.write(`copy-console: no assets at ${src} (fallback page will be served)\n`);
}
