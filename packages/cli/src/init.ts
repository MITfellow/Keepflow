/**
 * `agentstore agent init [dir] [--lang ts|py]` (M6 CLI).
 * Writes the scaffold files; refuses to overwrite existing files unless
 * `--force` is given. Never installs dependencies.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { CliError } from "./errors.js";
import { scaffoldFiles, type ScaffoldLang } from "./templates.js";

export interface InitResult {
  dir: string;
  created: string[];
  overwritten: string[];
}

export function initAgentProject(
  targetDir: string,
  lang: ScaffoldLang,
  opts: { force?: boolean; cwd?: string } = {},
): InitResult {
  const cwd = opts.cwd ?? process.cwd();
  const dir = path.resolve(cwd, targetDir);
  const projectName = path.basename(dir) || "my-agent";
  const files = scaffoldFiles({ lang, projectName });
  const conflicts = Object.keys(files).filter((name) => existsSync(path.join(dir, name)));
  if (conflicts.length > 0 && opts.force !== true) {
    throw new CliError(
      "files_exist",
      `refusing to overwrite existing file(s) in ${dir}: ${conflicts.join(", ")} (pass --force to overwrite)`,
    );
  }
  mkdirSync(dir, { recursive: true });
  const created: string[] = [];
  const overwritten: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    const existed = conflicts.includes(name);
    writeFileSync(path.join(dir, name), content, "utf8");
    (existed ? overwritten : created).push(name);
  }
  return { dir, created, overwritten };
}
