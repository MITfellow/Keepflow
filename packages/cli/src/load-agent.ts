/**
 * Workspace-module loading + agent-entry discovery (M6 CLI).
 *
 * Workspace packages (`@agentstore/agent`, `@agentstore/runtime-host`,
 * `@agentstore/arp-spec`) export TypeScript sources that plain Node cannot
 * load. This module therefore loads them through dynamic import with
 * honest resolution paths, in order:
 *   0. when this CLI itself runs from `dist/` (plain Node), repo-relative
 *      built entries (`services/runtime-host/dist/index.js`,
 *      `packages/sdk-ts/dist/index.js`) — plain Node cannot load the
 *      TypeScript sources below;
 *   1. the bare specifier (works under tsx/vitest and once pnpm links the
 *      workspace), then
 *   2. repo-relative source file URLs derived from this module's location
 *      (`packages/cli/src|dist` -> repo root), which works in a checkout
 *      without an install.
 * Every failure surfaces as a typed CliError naming the paths tried; no
 * command pretends a module loaded when it did not.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CliError } from "./errors.js";

/** Structural agent definition (sdk-ts `AgentDefinition` satisfies this). */
export interface AgentDefLike {
  name?: unknown;
  id?: unknown;
  version?: unknown;
  run?: unknown;
  input?: unknown;
  output?: unknown;
  tools?: unknown;
}

export function isAgentDefLike(value: unknown): value is AgentDefLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AgentDefLike).run === "function"
  );
}

/**
 * Extract an agent definition from an entry module's exports.
 * Convention (documented): `export default agent`, `export const agent`,
 * or `export const Agent`. Entries that call `serve(def, "stdio")`
 * themselves export nothing usable — the subprocess bootstrap handles
 * those; in-process loading reports that honestly.
 */
export function extractAgentDef(mod: unknown): AgentDefLike | null {
  if (typeof mod !== "object" || mod === null) return null;
  const rec = mod as Record<string, unknown>;
  for (const key of ["default", "agent", "Agent"]) {
    if (isAgentDefLike(rec[key])) return rec[key];
  }
  for (const value of Object.values(rec)) {
    if (isAgentDefLike(value)) return value;
  }
  return null;
}

const ENTRY_CANDIDATES = [
  "agent.ts",
  "src/agent.ts",
  "main.ts",
  "src/main.ts",
  "index.ts",
  "src/index.ts",
  "agent.js",
  "src/agent.js",
  "main.js",
  "index.js",
] as const;

/** Discover an entry file: explicit path wins, else cue list under cwd. */
export function discoverEntry(explicit: string | undefined, cwd: string): string | null {
  if (explicit !== undefined && explicit !== "") {
    const resolved = path.resolve(cwd, explicit);
    return existsSync(resolved) ? resolved : null;
  }
  for (const candidate of ENTRY_CANDIDATES) {
    const resolved = path.join(cwd, candidate);
    if (existsSync(resolved)) return resolved;
  }
  return null;
}

/**
 * True when this module was loaded from the CLI's built output
 * (`packages/cli/dist/load-agent.js`), where plain Node cannot import
 * the TypeScript workspace sources. Detected via this file's parent
 * directory name so src (tsx/vitest) runs keep the historical order.
 */
const RUNNING_FROM_DIST = ((): boolean => {
  try {
    return path.basename(path.dirname(fileURLToPath(import.meta.url))) === "dist";
  } catch {
    return false;
  }
})();

/**
 * Dynamically import a workspace module by bare specifier, falling back to
 * repo-relative source files. `repoRelative` paths are relative to the
 * repo root (e.g. "packages/sdk-ts/src/index.ts"). When running from
 * `dist/`, optional `distRelative` built entries are tried first (plain
 * Node cannot load the TypeScript sources); src runs ignore them.
 */
export async function loadWorkspaceModule(
  specifier: string,
  repoRelative: readonly string[],
  distRelative?: readonly string[],
): Promise<Record<string, unknown>> {
  const errors: string[] = [];
  const distCandidates = RUNNING_FROM_DIST ? (distRelative ?? []) : [];
  for (const rel of distCandidates) {
    const url = repoFileUrl(rel);
    if (url === null) continue;
    try {
      const mod = (await import(url.href)) as Record<string, unknown>;
      return mod;
    } catch (err) {
      errors.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    const mod = (await import(specifier)) as Record<string, unknown>;
    return mod;
  } catch (err) {
    errors.push(`${specifier}: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const rel of repoRelative) {
    const url = repoFileUrl(rel);
    if (url === null) continue;
    try {
      const mod = (await import(url.href)) as Record<string, unknown>;
      return mod;
    } catch (err) {
      errors.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const tried =
    distCandidates.length > 0
      ? `tried repo dist (${distCandidates.join(", ")}), bare specifier and repo sources (${repoRelative.join(", ")})`
      : `tried bare specifier and repo sources: ${repoRelative.join(", ")}`;
  throw new CliError(
    "module_unavailable",
    `could not load ${specifier} (${tried}). ` +
      `Run inside this repo after \`pnpm install\`, or via tsx. Details: ${errors.join("; ")}`,
  );
}

/** File URL for a repo-root-relative path, resolved from this module. */
export function repoFileUrl(repoRelative: string): URL | null {
  // This module lives at <root>/packages/cli/src|dist/load-agent.* — two
  // levels below the package dir, three below the repo root.
  for (const up of ["../../../", "../../"]) {
    const candidate = new URL(`${up}${repoRelative}`, import.meta.url);
    try {
      if (existsSync(fileURLToPath(candidate))) return candidate;
    } catch {
      // keep trying the next anchor
    }
  }
  return null;
}

export function repoPath(repoRelative: string): string | null {
  const url = repoFileUrl(repoRelative);
  return url === null ? null : fileURLToPath(url);
}

/** Import an agent entry file in-process (needs tsx/vitest for .ts). */
export async function importEntry(entryPath: string): Promise<unknown> {
  const url = resolvedEntryUrl(entryPath);
  try {
    return (await import(url.href)) as unknown;
  } catch (err) {
    throw new CliError(
      "entry_import_failed",
      `could not import agent entry ${entryPath} in this process (${err instanceof Error ? err.message : String(err)}). ` +
        `TypeScript entries need a TS loader: run the CLI via tsx (e.g. node_modules/.bin/tsx packages/cli/src/cli.ts ...) ` +
        `or export a plain .js entry.`,
    );
  }
}

function resolvedEntryUrl(entryPath: string): URL {
  const absolute = path.resolve(entryPath);
  return pathToFileURL(absolute);
}

/**
 * Load an entry and extract its agent definition, with honest errors.
 * A missing path and an existing-but-definitionless module are distinct.
 */
export async function loadAgentDef(entryPath: string): Promise<AgentDefLike> {
  if (!existsSync(entryPath)) {
    throw new CliError("entry_not_found", `agent entry not found: ${entryPath}`);
  }
  const mod = await importEntry(entryPath);
  const def = extractAgentDef(mod);
  if (def === null) {
    throw new CliError(
      "agent_def_not_found",
      `no agent definition exported from ${entryPath}. Export one (\`export default agent\`) created with defineAgent, ` +
        `or call serve(agent, "stdio") in the entry and use \`agentstore agent run\` (subprocess mode).`,
    );
  }
  return def;
}

/**
 * Resolve a tsx CLI entry (dist/cli.mjs) for subprocess agent execution.
 * Walks up from the entry directory and cwd, then falls back to the
 * repo's apps/api install (a dev-workspace path, labelled as such).
 * Returns null when no tsx is resolvable — callers must fail honestly or
 * use the Node --experimental-strip-types fallback.
 */
export function resolveTsxCli(searchFrom: readonly string[]): string | null {
  const starts = searchFrom.map((s) => path.resolve(s));
  const seen = new Set<string>();
  const queue: string[] = [...starts];
  while (queue.length > 0) {
    const dir = queue.shift() as string;
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, "node_modules", "tsx", "dist", "cli.mjs");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent !== dir) queue.push(parent);
    if (seen.size > 40) break;
  }
  return repoPath("apps/api/node_modules/tsx/dist/cli.mjs");
}

/** Absolute path of the compiled/bundled agent-subprocess bootstrap. */
export function resolveBootstrapPath(): string | null {
  for (const name of ["agent-bootstrap.ts", "agent-bootstrap.js"]) {
    const url = new URL(`./${name}`, import.meta.url);
    try {
      const p = fileURLToPath(url);
      if (existsSync(p)) return p;
    } catch {
      // try next
    }
  }
  return null;
}

export interface SdkModule {
  serve: (def: never, transport: never, opts?: unknown) => Promise<void>;
  zodToJsonSchema?: (schema: unknown) => Record<string, unknown>;
  [key: string]: unknown;
}

let sdkPromise: Promise<SdkModule> | null = null;

/** Load @agentstore/agent (cached). */
export function loadSdk(): Promise<SdkModule> {
  sdkPromise ??= loadWorkspaceModule(
    "@agentstore/agent",
    ["packages/sdk-ts/src/index.ts"],
    ["packages/sdk-ts/dist/index.js"],
  ) as Promise<SdkModule>;
  return sdkPromise;
}

let runtimeHostPromise: Promise<Record<string, unknown>> | null = null;

/** Load @agentstore/runtime-host (cached). */
export function loadRuntimeHost(): Promise<Record<string, unknown>> {
  runtimeHostPromise ??= loadWorkspaceModule(
    "@agentstore/runtime-host",
    ["services/runtime-host/src/index.ts"],
    ["services/runtime-host/dist/index.js"],
  );
  return runtimeHostPromise;
}

/** Optional @agentstore/test harness module: null when absent (honest). */
export async function tryLoadTestModule(): Promise<Record<string, unknown> | null> {
  try {
    return await loadWorkspaceModule("@agentstore/test", [
      "packages/test-ts/src/index.ts",
    ]);
  } catch {
    return null;
  }
}
