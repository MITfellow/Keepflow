/**
 * Local Core entrypoint (ADR-0017): load validated config, load the
 * stored pairing, and listen on 127.0.0.1 only. The startup line never
 * includes the paired token (it is not read for display anywhere).
 */
import type http from "node:http";

import { loadConfig, type LocalCoreConfig } from "./config.js";
import { createLocalCoreServer } from "./server.js";
import { LocalConfigStore } from "./store.js";

export * from "./config.js";
export * from "./store.js";
export * from "./server.js";
export * from "./ui.js";

export interface StartedLocalCore {
  config: LocalCoreConfig;
  store: LocalConfigStore;
  server: http.Server;
  port: number;
}

/** Create the store + server and listen on the configured loopback port. */
export async function startLocalCore(
  config: LocalCoreConfig = loadConfig(),
): Promise<StartedLocalCore> {
  const store = new LocalConfigStore(config.dataDir);
  await store.load();
  const server = createLocalCoreServer(config, store);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = address !== null && typeof address === "object" ? address.port : config.port;
  return { config, store, server, port };
}

async function main(): Promise<void> {
  const started = await startLocalCore();
  console.log(`local-core listening http://127.0.0.1:${started.port}`);
  const shutdown = (): void => {
    started.server.close(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isMain = process.argv[1]?.endsWith("index.ts") || process.argv[1]?.endsWith("index.js");
if (isMain) {
  main().catch(() => {
    // No config values or error detail are echoed: invalid env config
    // throws generic messages, and a busy port needs no internals here.
    console.error("local-core failed to start (check configuration and that the port is free)");
    process.exit(1);
  });
}
