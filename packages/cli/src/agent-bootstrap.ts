/**
 * Subprocess bootstrap for `agentstore agent run|dev|eval` (M6 CLI).
 *
 * Spawned by the emulator via tsx (or Node --experimental-strip-types):
 *   tsx agent-bootstrap.ts <entry>
 * It imports the entry module, extracts an exported agent definition
 * (`export default agent` / `agent` / `Agent`, see load-agent.ts), and
 * serves it over stdio. Entries that call `serve(def, "stdio")`
 * themselves export no definition: the bootstrap then stays alive on
 * stdin until EOF so the emulator session can proceed — do not both
 * export a definition AND call serve() in the same entry.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { extractAgentDef } from "./load-agent.js";

async function loadSdkServe(): Promise<(def: unknown, transport: "stdio", opts?: { capabilities?: string[] }) => Promise<void>> {
  const specifier: string = "@agentstore/agent";
  const candidates: Array<() => Promise<Record<string, unknown>>> = [
    async () => (await import(specifier)) as Record<string, unknown>,
  ];
  for (const rel of ["../../sdk-ts/src/index.ts", "../../../packages/sdk-ts/src/index.ts", "../sdk-ts/src/index.ts"]) {
    candidates.push(async () => {
      const url = new URL(rel, import.meta.url);
      if (!existsSync(fileURLToPath(url))) throw new Error(`missing ${rel}`);
      return (await import(url.href)) as Record<string, unknown>;
    });
  }
  const errors: string[] = [];
  for (const attempt of candidates) {
    try {
      const mod = await attempt();
      const serve = mod["serve"];
      if (typeof serve === "function") return serve as (def: unknown, t: "stdio", o?: { capabilities?: string[] }) => Promise<void>;
      errors.push("serve export missing");
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  throw new Error(`could not load @agentstore/agent serve(): ${errors.join("; ")}`);
}

async function main(): Promise<void> {
  const entry = process.argv[2];
  if (entry === undefined || entry === "") {
    process.stderr.write("agent-bootstrap: usage: agent-bootstrap <entry>\n");
    process.exit(2);
  }
  const entryPath = path.resolve(entry);
  const mod = (await import(pathToFileURL(entryPath).href)) as unknown;
  const def = extractAgentDef(mod);
  if (def !== null) {
    const serve = await loadSdkServe();
    // Request the full local capability set so ui/memory/artifacts/
    // children flows work in the emulator (host intersects anyway).
    const capabilities = [
      "durable_replay", "checkpoint", "streaming_model", "streaming_tool",
      "memory", "artifacts", "ui", "children", "a2a", "triggers", "taint_labels",
    ];
    await serve(def, "stdio", { capabilities });
    return;
  }
  // No exported definition: assume the entry called serve() itself.
  // Keep the process alive until the emulator closes stdin.
  process.stderr.write(
    "[agent-bootstrap] no exported agent definition found; assuming the entry calls serve(def, \"stdio\") itself. Continuing on stdin.\n",
  );
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
    // If stdin is already flowing (frames buffered), the entry's own
    // serve loop owns it; simply park until EOF.
    process.stdin.resume();
  });
}

main().catch((err: unknown) => {
  process.stderr.write(`[agent-bootstrap] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
