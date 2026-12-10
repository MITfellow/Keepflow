/**
 * `agentstore agent replay-test` (M6 CLI): replay arp-spec golden
 * scenarios (GT-1..GT-13, GT-15, GT-16) through the ScriptedHost
 * simulator for self-consistency, via the arp-spec `runGolden` runner
 * loaded dynamically (the simulator is not a package export).
 *
 * Default corpus: the repo's packages/arp-spec/goldens directory.
 * `--corpus <dir>` reads bundle JSON files from another directory;
 * each file must be a golden scenario {id, steps, final?}.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { CliError } from "./errors.js";
import { findGoldensDir } from "./doctor.js";
import { repoFileUrl } from "./load-agent.js";

export interface GoldenScenarioLike {
  id: string;
  title?: string;
  config?: Record<string, unknown>;
  steps: unknown[];
  final?: Record<string, unknown>;
}

export interface ReplayCaseResult {
  file: string;
  id: string;
  passed: boolean;
  checks?: number;
  error?: string;
}

export interface ReplaySummary {
  corpus: string;
  total: number;
  passed: number;
  failed: number;
  results: ReplayCaseResult[];
}

type RunGoldenFn = (scenario: GoldenScenarioLike) => Promise<{ id: string; checks: number }>;

let runGoldenPromise: Promise<RunGoldenFn> | null = null;

export function loadRunGolden(): Promise<RunGoldenFn> {
  runGoldenPromise ??= (async () => {
    const simulatorSpecifier: string = "@agentstore/arp-spec/simulator";
    const candidates: Array<() => Promise<Record<string, unknown>>> = [
      async () => (await import(simulatorSpecifier)) as Record<string, unknown>,
    ];
    for (const rel of [
      "packages/arp-spec/src/simulator/runner.ts",
      "packages/arp-spec/src/simulator/runner.js",
    ]) {
      candidates.push(async () => {
        const url = repoFileUrl(rel);
        if (url === null) throw new Error(`missing ${rel}`);
        return (await import(url.href)) as Record<string, unknown>;
      });
    }
    const errors: string[] = [];
    for (const attempt of candidates) {
      try {
        const mod = await attempt();
        const fn = mod["runGolden"];
        if (typeof fn === "function") return fn as RunGoldenFn;
        errors.push("runGolden export missing");
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    throw new CliError(
      "simulator_unavailable",
      `could not load the arp-spec golden runner (runGolden): ${errors.join("; ")}. ` +
        `Run via tsx/vitest from this repo, or after \`pnpm install\`.`,
    );
  })();
  return runGoldenPromise;
}

export function listCorpusFiles(corpusDir: string): string[] {
  if (!existsSync(corpusDir)) {
    throw new CliError("corpus_not_found", `replay corpus directory not found: ${corpusDir}`);
  }
  return readdirSync(corpusDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => path.join(corpusDir, name));
}

function parseScenario(file: string): GoldenScenarioLike {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (err) {
    throw new Error(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("golden scenario must be a JSON object {id, steps}");
  }
  const rec = parsed as Record<string, unknown>;
  if (typeof rec["id"] !== "string" || !Array.isArray(rec["steps"])) {
    throw new Error("golden scenario must have string id and steps[] (see packages/arp-spec/goldens)");
  }
  return parsed as GoldenScenarioLike;
}

/**
 * Replay every golden in a corpus directory. `only` restricts to named
 * files (used by this package's own tests). A failure in one file never
 * aborts the rest; the summary carries each error.
 */
export async function runReplayCorpus(
  corpusDir: string,
  opts: { only?: readonly string[]; runGolden?: RunGoldenFn } = {},
): Promise<ReplaySummary> {
  const runGolden = opts.runGolden ?? (await loadRunGolden());
  const all = listCorpusFiles(corpusDir);
  const files = opts.only !== undefined
    ? all.filter((f) => opts.only?.includes(path.basename(f)))
    : all;
  if (files.length === 0) {
    throw new CliError("corpus_empty", `no golden JSON files found in ${corpusDir}${opts.only !== undefined ? ` matching [${opts.only.join(", ")}]` : ""}`);
  }
  const results: ReplayCaseResult[] = [];
  for (const file of files) {
    const base = path.basename(file);
    try {
      const scenario = parseScenario(file);
      const outcome = await runGolden(scenario);
      results.push({ file: base, id: outcome.id, passed: true, checks: outcome.checks });
    } catch (err) {
      results.push({
        file: base,
        id: base.replace(/\.json$/, ""),
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const passed = results.filter((r) => r.passed).length;
  return { corpus: corpusDir, total: results.length, passed, failed: results.length - passed, results };
}

/** Resolve the default corpus (arp-spec goldens) for a cwd. */
export function defaultCorpusDir(cwd: string): string {
  const found = findGoldensDir(cwd);
  if (found === null) {
    throw new CliError(
      "corpus_not_found",
      "arp-spec goldens not found (packages/arp-spec/goldens). Run from this repo or pass --corpus <dir>.",
    );
  }
  return found;
}

export { pathToFileURL };
