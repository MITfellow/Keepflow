/**
 * Resolves how to run a TypeScript fixture script in a subprocess before
 * `pnpm install` has created this package's own node_modules: prefer the
 * already-installed apps/api tsx CLI entry (node <cli.mjs>), falling back
 * to the apps/api .bin shim (tsx.CMD on win32 / tsx elsewhere).
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const testDir = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(testDir, "..");
const repoRoot = resolve(packageDir, "..", "..");

export function tsxCommand(): { command: string; args: string[] } {
  const cli = join(repoRoot, "apps", "api", "node_modules", "tsx", "dist", "cli.mjs");
  if (existsSync(cli)) return { command: process.execPath, args: [cli] };
  const bin = join(repoRoot, "apps", "api", "node_modules", ".bin", process.platform === "win32" ? "tsx.CMD" : "tsx");
  return { command: bin, args: [] };
}

export function fixturePath(name: string): string {
  return join(packageDir, "test", "fixtures", name);
}
