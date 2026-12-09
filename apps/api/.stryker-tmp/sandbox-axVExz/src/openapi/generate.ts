// @ts-nocheck
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp, configFromEnv } from "../index.js";

/**
 * OpenAPI generation pipeline (M0): builds the app, asks Fastify for the
 * spec derived from route schemas, and writes docs/openapi.generated.json.
 * CI (once the remote exists) re-runs this and fails on any diff.
 */
async function main(): Promise<void> {
  const app = buildApp(configFromEnv({}));
  await app.ready();
  const spec = app.swagger();
  const here = dirname(fileURLToPath(import.meta.url));
  const out = resolve(here, "../../../../docs/openapi.generated.json");
  writeFileSync(out, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ msg: "openapi written", path: out }));
  await app.close();
}

main().catch((err: unknown) => {
  console.error(JSON.stringify({ msg: "openapi generate failed", error: String(err).slice(0, 300) }));
  process.exit(1);
});
