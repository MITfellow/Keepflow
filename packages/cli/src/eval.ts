/**
 * `agentstore agent eval <suite>` runner (M6 CLI).
 *
 * Suite format (JSON; `.yaml` accepted when a YAML parser is resolvable
 * from the workspace — JSON is valid YAML subset and always works):
 *   { "name": string,
 *     "cases": [{ "name": string, "input": unknown,
 *                 "expectOutputContains"?: string,
 *                 "expectOutputEquals"?: unknown,
 *                 "expectToolCalls"?: string[],
 *                 "expectStatus"?: "completed" | "failed",
 *                 "modelResponses"?: (string | {content:string})[],
 *                 "signals"?: [{ "name": string, "payload"?: unknown, "afterMs"?: number }] }] }
 *
 * Each case is an ordinary emulator run against a deterministic fake or
 * scripted model (per-case `modelResponses`), so results are
 * reproducible. Output is a JSON summary; the CLI exits non-zero when
 * any case fails.
 */
import { readFileSync } from "node:fs";

import { CliError } from "./errors.js";
import { Emulator, type ModelResponses, type RunResult } from "./emulator.js";
import { repoPath, type AgentDefLike } from "./load-agent.js";

export interface EvalSignal {
  name: string;
  payload?: unknown;
  afterMs?: number;
}

export interface EvalCase {
  name: string;
  input: unknown;
  expectOutputContains?: string;
  expectOutputEquals?: unknown;
  expectToolCalls?: string[];
  expectStatus?: "completed" | "failed";
  modelResponses?: ModelResponses;
  signals?: EvalSignal[];
}

export interface EvalSuite {
  name: string;
  cases: EvalCase[];
}

export interface EvalCaseResult {
  name: string;
  passed: boolean;
  status: string;
  output?: unknown;
  toolCalls: string[];
  costMinor: number;
  failures: string[];
}

export interface EvalSummary {
  suite: string;
  passed: number;
  failed: number;
  cases: EvalCaseResult[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Validate parsed suite JSON into the typed shape (boundary check). */
export function validateEvalSuite(raw: unknown, sourceName: string): EvalSuite {
  const rec = asRecord(raw);
  if (rec === null) throw new CliError("invalid_argument", `${sourceName}: suite must be a JSON object {name, cases[]}`);
  const name = typeof rec["name"] === "string" && rec["name"] !== "" ? rec["name"] : undefined;
  if (name === undefined) throw new CliError("invalid_argument", `${sourceName}: suite.name (non-empty string) is required`);
  const rawCases = rec["cases"];
  if (!Array.isArray(rawCases) || rawCases.length === 0) {
    throw new CliError("invalid_argument", `${sourceName}: suite.cases must be a non-empty array`);
  }
  const cases: EvalCase[] = rawCases.map((rawCase, i) => {
    const entry = asRecord(rawCase);
    if (entry === null) throw new CliError("invalid_argument", `${sourceName}: cases[${i}] must be an object`);
    const caseName = typeof entry["name"] === "string" && entry["name"] !== "" ? entry["name"] : undefined;
    if (caseName === undefined) throw new CliError("invalid_argument", `${sourceName}: cases[${i}].name is required`);
    if (!("input" in entry)) throw new CliError("invalid_argument", `${sourceName}: cases[${i}] (${caseName}).input is required`);
    const out: EvalCase = { name: caseName, input: entry["input"] };
    if (typeof entry["expectOutputContains"] === "string") out.expectOutputContains = entry["expectOutputContains"];
    if ("expectOutputEquals" in entry) out.expectOutputEquals = entry["expectOutputEquals"];
    if (Array.isArray(entry["expectToolCalls"])) {
      out.expectToolCalls = entry["expectToolCalls"].filter((t): t is string => typeof t === "string");
    }
    if (entry["expectStatus"] === "completed" || entry["expectStatus"] === "failed") out.expectStatus = entry["expectStatus"];
    if (Array.isArray(entry["modelResponses"])) {
      out.modelResponses = entry["modelResponses"] as ModelResponses;
    }
    if (Array.isArray(entry["signals"])) {
      out.signals = (entry["signals"] as unknown[]).flatMap((s) => {
        const sig = asRecord(s);
        if (sig === null || typeof sig["name"] !== "string") return [];
        return [{
          name: sig["name"],
          ...("payload" in sig ? { payload: sig["payload"] } : {}),
          ...(typeof sig["afterMs"] === "number" ? { afterMs: sig["afterMs"] } : {}),
        }];
      });
    }
    return out;
  });
  return { name, cases };
}

/** Try a workspace-resolvable YAML parser (apps/api carries `yaml`). */
async function tryParseYaml(text: string): Promise<unknown | null> {
  const candidates: Array<() => Promise<Record<string, unknown>>> = [];
  const fromRepo = repoPath("apps/api/node_modules/yaml/dist/index.js");
  if (fromRepo !== null) {
    candidates.push(async () => {
      const { pathToFileURL } = await import("node:url");
      return (await import(pathToFileURL(fromRepo).href)) as Record<string, unknown>;
    });
  }
  for (const attempt of candidates) {
    try {
      const mod = await attempt();
      const parse = mod["parse"] as ((t: string) => unknown) | undefined;
      if (typeof parse === "function") return parse(text);
    } catch {
      // fall through to the honest error below
    }
  }
  return null;
}

/** Parse a suite file (JSON always; YAML when a parser is resolvable). */
export async function parseEvalSuiteFile(file: string): Promise<EvalSuite> {
  const text = readFileSync(file, "utf8");
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch (err) {
      throw new CliError("invalid_argument", `${file}: invalid JSON suite (${err instanceof Error ? err.message : String(err)})`);
    }
    return validateEvalSuite(parsed, file);
  }
  const yamlParsed = await tryParseYaml(text);
  if (yamlParsed !== null) return validateEvalSuite(yamlParsed, file);
  throw new CliError(
    "yaml_unavailable",
    `${file}: YAML suite but no YAML parser is resolvable from this workspace. ` +
      `Save the suite as JSON instead (JSON is a valid YAML 1.2 subset and always works in M6).`,
  );
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function toolNames(result: RunResult): string[] {
  return result.toolCalls.map((t) => (typeof t === "string" ? t : t.toolId));
}

export function checkEvalCase(c: EvalCase, result: RunResult): string[] {
  const failures: string[] = [];
  const expectedStatus = c.expectStatus ?? "completed";
  if (result.status !== expectedStatus) {
    failures.push(
      `expected status ${expectedStatus}, got ${result.status}` +
        (result.error !== undefined ? ` (${result.error.code ?? ""} ${result.error.message})` : ""),
    );
  }
  if (c.expectOutputContains !== undefined) {
    const haystack = JSON.stringify(result.output ?? "");
    if (!haystack.includes(c.expectOutputContains)) {
      failures.push(`expected output to contain ${JSON.stringify(c.expectOutputContains)}, got ${JSON.stringify(result.output ?? null)}`);
    }
  }
  if ("expectOutputEquals" in c && !deepEqual(result.output, c.expectOutputEquals)) {
    failures.push(`expected output ${JSON.stringify(c.expectOutputEquals)}, got ${JSON.stringify(result.output ?? null)}`);
  }
  if (c.expectToolCalls !== undefined) {
    const actual = toolNames(result);
    for (const expected of c.expectToolCalls) {
      if (!actual.includes(expected)) failures.push(`expected tool call ${expected}, got [${actual.join(", ")}]`);
    }
  }
  return failures;
}

export interface EvalRunnerDeps {
  emulator: Emulator;
  /** How to execute one case. Defaults by agent source below. */
  runCase?: (c: EvalCase) => Promise<RunResult>;
  timeoutMs?: number;
}

/**
 * Run a suite against an emulator. Provide exactly one of `agentDef`
 * (in-process, used by tests) or `entry` (subprocess per case).
 */
export async function runEvalSuite(
  suite: EvalSuite,
  deps: {
    emulator: Emulator;
    agentDef?: AgentDefLike;
    entry?: string;
    timeoutMs?: number;
  },
): Promise<EvalSummary> {
  if (deps.agentDef === undefined && deps.entry === undefined) {
    throw new CliError("invalid_argument", "eval requires an agent definition (in-process) or an entry file (subprocess)");
  }
  const results: EvalCaseResult[] = [];
  for (const c of suite.cases) {
    const runOpts = {
      ...(c.modelResponses !== undefined ? { modelResponses: c.modelResponses } : {}),
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    };
    const handle = deps.agentDef !== undefined
      ? await deps.emulator.startInProcess(deps.agentDef, c.input, runOpts)
      : await deps.emulator.startSubprocess(deps.entry as string, c.input, runOpts);
    if (c.signals !== undefined) {
      for (const sig of c.signals) {
        const delay = sig.afterMs ?? 250;
        setTimeout(() => {
          void deps.emulator.deliverSignal(handle.runId, sig.name, sig.payload ?? null).catch(() => undefined);
        }, delay).unref?.();
      }
    }
    let result: RunResult;
    try {
      result = await deps.emulator.waitFor(handle.runId, deps.timeoutMs ?? 30_000);
    } catch (err) {
      result = {
        runId: handle.runId,
        status: "timeout",
        state: "unknown",
        error: { message: err instanceof Error ? err.message : String(err) },
        events: [],
        toolCalls: [],
        costMinor: 0,
      };
    }
    const failures = checkEvalCase(c, result);
    results.push({
      name: c.name,
      passed: failures.length === 0,
      status: result.status,
      ...(result.output !== undefined ? { output: result.output } : {}),
      toolCalls: toolNames(result),
      costMinor: result.costMinor,
      failures,
    });
  }
  const passed = results.filter((r) => r.passed).length;
  return { suite: suite.name, passed, failed: results.length - passed, cases: results };
}
