#!/usr/bin/env node
/**
 * agentstore CLI entrypoint (bin `agentstore`, ADR-0012 arbitration).
 *
 * Authoring commands live under `agentstore agent ...`; bare portal
 * verbs (validate/pack/submit/status/preview-link/test) are the remote
 * `/dev/v1` surface (portal D7, ./portal.ts), and top-level `test` is a
 * remote playground dry-run — never the local emulator (`agent test`).
 *
 * The built dist/cli.js runs under plain Node for help/doctor/init;
 * commands that need agent/runtime modules load them dynamically and
 * fail with loader guidance when no TS loader/install is present.
 */
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { runAgentTests, tryLoadDefInProcess } from "./agent-test.js";
import {
  AGENT_COMMANDS,
  HELP_LOCAL,
  HELP_ROOT,
  PORTAL_VERBS,
  VERSION,
  flagBool,
  flagValue,
  helpFor,
  helpForLocal,
  parseArgs,
  parseJsonFlag,
  parsePort,
  type ParsedArgs,
} from "./args.js";
import {
  ejectIrFile,
  generateManifestFile,
  manifestFromOpenApiJson,
} from "./codegen.js";
import {
  doctorChecks,
  formatDoctorChecklist,
  formatDoctorReport,
  runDoctor,
  type ProbeFn,
} from "./doctor.js";
import {
  LOCAL_CORE_NOT_RUNNING_LINE,
  LOCAL_CORE_START_COMMAND,
  formatLocalStatusHuman,
  pairLocalCore,
  probeLocalCore,
  resolveCoreTokenFilePath,
} from "./local.js";
import { Emulator, type RunHandle } from "./emulator.js";
import { CliError } from "./errors.js";
import {
  HARNESS_MODES,
  isHarnessMode,
  resolveHarnessEntry,
  runHeadless,
  type HarnessMode,
  type SessionFactory,
} from "./harness.js";
import { runHarnessServer } from "./harness-server.js";
import { readTrust, resolveAgentstoreHome, runRepl } from "./repl.js";
import { parseEvalSuiteFile, runEvalSuite } from "./eval.js";
import { initAgentProject } from "./init.js";
import {
  parseBundleText,
  redactValue,
  summarizeEvents,
  type BundleEvent,
} from "./jsonl-history.js";
import { discoverEntry } from "./load-agent.js";
import {
  PortalClient,
  portalVerbHelp,
  redactSecret,
  resolvePortalSettings,
  type PortalFetchFn,
} from "./portal.js";
import { defaultCorpusDir, runReplayCorpus } from "./replay-test.js";
import { runUpgrade } from "./upgrade.js";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface CliDeps {
  probe?: ProbeFn;
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Stop dev/replay loops without a real signal (tests). */
  stopAfterMs?: number;
  /** Injectable fetch for portal verbs (tests); defaults to global fetch. */
  fetchFn?: PortalFetchFn;
  /** REPL/headless harness injection (tests). */
  isTTY?: boolean;
  stdin?: NodeJS.ReadableStream;
  stdoutStream?: NodeJS.WritableStream;
  sessionFactory?: SessionFactory;
  replHomeDir?: string;
  /** Explicit session-store home (tests); falls back to replHomeDir/env. */
  sessionHomeDir?: string;
  interruptEmitter?: { on(event: "SIGINT", listener: () => void): unknown };
}

const defaultIO: CliIO = {
  stdout: (t) => process.stdout.write(t.endsWith("\n") ? t : `${t}\n`),
  stderr: (t) => process.stderr.write(t.endsWith("\n") ? t : `${t}\n`),
};

/** Root help appends the File Journal note (help text lives in args.ts). */
const HELP_ROOT_JOURNAL_NOTE =
  "\n\nFile Journal (harness sessions, Brief F §4.8): each run snapshots the project " +
  "before/after under $AGENTSTORE_HOME/journal; headless JSON reports a `journal` " +
  "field, and the REPL gains /changes and /undo. Protected files (.env, keys, " +
  "credential dirs) are never copied. --no-persist also disables the journal.";

/** Internal commands (not part of the public authoring surface). */
const HELP_ROOT_INTERNAL_NOTE =
  "\n\nInternal:\n" +
  "  agentstore harness-server                 newline-delimited JSON RPC over stdin/stdout\n" +
  "                                            for Desktop chat (stdout is protocol-only)";

const HELP_HARNESS_SERVER =
  "agentstore harness-server (internal)\n\n" +
  "Newline-delimited JSON RPC over stdin/stdout for Desktop chat; stdout carries\n" +
  "protocol events only (diagnostics go to stderr).\n" +
  "In:  {\"cmd\":\"start\",\"entry\":\"...\",\"cwd\":\"...\",\"mode\":\"ask\",\"home\":\"...\"}\n" +
  "     {\"cmd\":\"mode\",\"mode\":\"plan|ask|edit|auto|restricted\"} · {\"cmd\":\"agent\",\"entry\":\"...\"}\n" +
  "     {\"cmd\":\"task\",\"text\":\"...\"} · {\"cmd\":\"approve\",\"approvalId\":\"...\",\"decision\":\"once|deny|task|project\"}\n" +
  "     {\"cmd\":\"stop\"} · {\"cmd\":\"undo\"} · {\"cmd\":\"shutdown\"}\n" +
  "Out: started | line | approval | result | mode | undo | stopped | error (JSON lines)\n" +
  "Exits 0 on shutdown/EOF.";

function printHelpRoot(io: CliIO): void {
  io.stdout(`${HELP_ROOT}${HELP_ROOT_JOURNAL_NOTE}${HELP_ROOT_INTERNAL_NOTE}`);
}

function requireEntry(explicit: string | undefined, cwd: string, usage: string): string {
  const found = discoverEntry(explicit, cwd);
  if (found === null) {
    throw new CliError(
      "entry_not_found",
      explicit !== undefined
        ? `entry not found: ${explicit}`
        : `no agent entry found under ${cwd} (looked for agent.ts, src/agent.ts, main.ts, index.ts, .js variants). ${usage}`,
    );
  }
  return found;
}

async function waitForStop(deps: CliDeps): Promise<void> {
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
    if (deps.stopAfterMs !== undefined) {
      setTimeout(finish, deps.stopAfterMs).unref?.();
    }
  });
}

function findRunFile(runId: string, cwd: string): string | null {
  const safe = runId.replace(/[^A-Za-z0-9._-]/g, "_");
  let dir = path.resolve(cwd);
  for (let i = 0; i < 5; i += 1) {
    const candidate = path.join(dir, ".agentstore", "runs", `${safe}.jsonl`);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function cmdDev(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const entry = requireEntry(parsed.positionals[2], cwd, "Pass an entry: agentstore agent dev <entry>");
  const port = parsePort(parsed, 5599);
  const input = parseJsonFlag(flagValue(parsed, "input"), "--input") ?? {};
  const emulator = new Emulator({ port, entry, runsDir: path.join(cwd, ".agentstore", "runs"), loadExisting: true, env: deps.env });
  const { port: actual } = await emulator.start();
  io.stdout(`agentstore dev: emulator on http://127.0.0.1:${actual} (model: ${emulator.banner})`);
  io.stdout(`entry: ${entry}`);
  io.stdout("hot reload: file changes restart the agent subprocess as a fresh run (memory/artifacts persist in the emulator; prior histories are retained). Ctrl-C to stop.");

  let handle: RunHandle | null = null;
  const startRun = async (): Promise<void> => {
    try {
      handle = await emulator.startSubprocess(entry, input);
      io.stdout(`run ${handle.runId} started (watch it in the Dev Console)`);
      void handle.done.then((r) => {
        io.stdout(`run ${r.runId} ${r.status}${r.error !== undefined ? `: ${r.error.message}` : ""}`);
      }).catch(() => undefined);
    } catch (err) {
      io.stderr(`failed to start agent: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  await startRun();

  let debounce: ReturnType<typeof setTimeout> | null = null;
  let watcher: FSWatcher | null = null;
  try {
    watcher = watch(path.dirname(entry), (_event, filename) => {
      if (filename !== null && filename !== undefined && String(filename) !== path.basename(entry)) return;
      if (debounce !== null) clearTimeout(debounce);
      debounce = setTimeout(() => {
        void (async () => {
          io.stdout("entry changed — restarting agent subprocess (fresh run; see hot-reload note)");
          if (handle !== null) {
            await emulator.cancel(handle.runId).catch(() => undefined);
            await emulator.stopRun(handle.runId).catch(() => undefined);
          }
          await startRun();
        })();
      }, 300);
    });
  } catch (err) {
    io.stderr(`warning: file watching unavailable (${err instanceof Error ? err.message : String(err)}); emulator stays up without hot reload`);
  }

  try {
    await waitForStop(deps);
  } finally {
    if (debounce !== null) clearTimeout(debounce);
    watcher?.close();
    await emulator.stop().catch(() => undefined);
  }
  io.stdout("agentstore dev: stopped cleanly");
  return 0;
}

async function cmdTest(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const entry = requireEntry(parsed.positionals[2], cwd, "Pass an entry: agentstore agent test <entry>");
  const input = parseJsonFlag(flagValue(parsed, "input"), "--input");
  const signalName = flagValue(parsed, "signal");
  const signalPayload = parseJsonFlag(flagValue(parsed, "data"), "--data");
  const emulator = new Emulator({ runsDir: path.join(cwd, ".agentstore", "runs"), loadExisting: false, env: deps.env });
  try {
    const def = await tryLoadDefInProcess(entry);
    const report = await runAgentTests({
      emulator,
      ...(def !== null ? { agentDef: def } : {}),
      ...(def === null ? { entry } : {}),
      ...(input !== undefined ? { sampleInput: input } : {}),
      ...(signalName !== undefined ? { signalName } : {}),
      ...(signalPayload !== undefined ? { signalPayload } : {}),
    });
    io.stdout(`harness: ${report.harnessSource} — ${report.harnessNote}`);
    io.stdout(`hello: ${report.hello.status} — ${report.hello.detail}`);
    io.stdout(`crash-sample: ${report.crashSample.status} — ${report.crashSample.detail}`);
    return report.passed ? 0 : 1;
  } finally {
    await emulator.stop().catch(() => undefined);
  }
}

async function cmdEval(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const suiteFile = parsed.positionals[2];
  if (suiteFile === undefined) {
    throw new CliError("invalid_argument", "usage: agentstore agent eval <suite.json|yaml> [--entry FILE]");
  }
  const suitePath = path.resolve(cwd, suiteFile);
  const suite = await parseEvalSuiteFile(suitePath);
  const explicitEntry = flagValue(parsed, "entry");
  const entryCandidate = explicitEntry ?? discoverEntry(undefined, path.dirname(suitePath)) ?? discoverEntry(undefined, cwd);
  if (entryCandidate === null) {
    throw new CliError("entry_not_found", `no agent entry found near ${suitePath} or cwd; pass --entry <file>`);
  }
  const timeoutRaw = flagValue(parsed, "timeout-ms");
  const timeoutMs = timeoutRaw !== undefined ? Number(timeoutRaw) : undefined;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new CliError("invalid_argument", `--timeout-ms must be a positive number, got ${timeoutRaw}`);
  }
  const emulator = new Emulator({ runsDir: path.join(cwd, ".agentstore", "runs"), loadExisting: false, env: deps.env });
  try {
    // In-process when importable (fast, deterministic); subprocess otherwise.
    const def = await tryLoadDefInProcess(entryCandidate).catch(() => null);
    const summary = await runEvalSuite(suite, {
      emulator,
      ...(def !== null ? { agentDef: def } : { entry: entryCandidate }),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    io.stdout(JSON.stringify(summary, null, 2));
    return summary.failed === 0 ? 0 : 1;
  } finally {
    await emulator.stop().catch(() => undefined);
  }
}

async function cmdReplayTest(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const corpus = flagValue(parsed, "corpus") !== undefined
    ? path.resolve(cwd, flagValue(parsed, "corpus") as string)
    : defaultCorpusDir(cwd);
  const summary = await runReplayCorpus(corpus);
  for (const r of summary.results) {
    io.stdout(r.passed ? `ok   ${r.id} (${r.file}, ${String(r.checks ?? 0)} checks)` : `FAIL ${r.id} (${r.file}): ${r.error ?? "unknown"}`);
  }
  io.stdout(`replay-test: ${summary.passed}/${summary.total} goldens passed (corpus ${summary.corpus})`);
  return summary.failed === 0 ? 0 : 1;
}

function loadInspectEvents(target: string, cwd: string): { runId: string; events: BundleEvent[] } {
  const looksLikeFile = target.endsWith(".json") || target.endsWith(".jsonl") || target.includes("/") || target.includes("\\");
  if (looksLikeFile) {
    const file = path.resolve(cwd, target);
    try {
      const text = readFileSync(file, "utf8");
      const bundle = parseBundleText(text, file);
      return { runId: bundle.runId ?? path.basename(file).replace(/\.(jsonl|json)$/, ""), events: bundle.events };
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new CliError("bundle_not_found", `bundle file not found: ${file}`);
      }
      throw err;
    }
  }
  const file = findRunFile(target, cwd);
  if (file === null) {
    throw new CliError(
      "run_not_found",
      `no recorded run "${target}" under .agentstore/runs (searched upward from ${cwd}). Pass a bundle file path instead.`,
    );
  }
  const bundle = parseBundleText(readFileSync(file, "utf8"), file);
  return { runId: target, events: bundle.events };
}

async function cmdInspect(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const target = parsed.positionals[2];
  if (target === undefined) throw new CliError("invalid_argument", "usage: agentstore agent inspect <runId|bundle>");
  const { runId, events } = loadInspectEvents(target, cwd);
  const summary = summarizeEvents(events);
  if (flagBool(parsed, "json")) {
    io.stdout(JSON.stringify({ runId, ...summary, events: redactValue(events) }, null, 2));
    return 0;
  }
  io.stdout(`run ${runId} — ${summary.totalEvents} events — ${summary.derivedState}`);
  io.stdout(`cost totals: ${summary.costMinor} minor units (summed from recorded cost fields)`);
  io.stdout(`tool calls: ${summary.toolCalls.length > 0 ? summary.toolCalls.join(", ") : "(none recorded)"}`);
  io.stdout("step tree:");
  for (const step of summary.steps) {
    const label = step.stepPath === "" ? "(root)" : step.stepPath;
    io.stdout(`  ${label}: ${step.kinds.join(", ")}`);
  }
  io.stdout("kinds:");
  for (const [kind, count] of Object.entries(summary.byKind).sort()) {
    io.stdout(`  ${kind} ×${count}`);
  }
  return 0;
}

async function cmdReplay(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const target = parsed.positionals[2];
  if (target === undefined) throw new CliError("invalid_argument", "usage: agentstore agent replay <bundle> [--port N]");
  const port = parsePort(parsed, 5599);
  const { runId, events } = loadInspectEvents(target, cwd);
  const emulator = new Emulator({
    port,
    runsDir: path.join(cwd, ".agentstore", "runs"),
    loadExisting: false,
    env: deps.env,
    replay: { runId, events },
  });
  const { port: actual } = await emulator.start();
  io.stdout(`agentstore replay: Dev Console (read-only) at http://127.0.0.1:${actual} — run ${runId}, ${events.length} events`);
  try {
    await waitForStop(deps);
  } finally {
    await emulator.stop().catch(() => undefined);
  }
  io.stdout("agentstore replay: stopped cleanly");
  return 0;
}

async function cmdSignal(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const runId = parsed.positionals[2];
  const name = parsed.positionals[3];
  if (runId === undefined || name === undefined) {
    throw new CliError("invalid_argument", "usage: agentstore agent signal <runId> <name> --data JSON [--port N]");
  }
  const port = parsePort(parsed, 5599);
  const payload = parseJsonFlag(flagValue(parsed, "data"), "--data") ?? null;
  const url = `http://127.0.0.1:${port}/api/runs/${encodeURIComponent(runId)}/signal`;
  // H-3: obtain the per-boot control token from the loopback health endpoint.
  let token: string | undefined;
  try {
    const health = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5000) });
    const hj = (await health.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof hj["controlToken"] === "string") token = hj["controlToken"];
  } catch {
    token = undefined;
  }
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token !== undefined ? { "x-emulator-token": token } : {}),
      },
      body: JSON.stringify({ name, payload }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    throw new CliError(
      "emulator_unreachable",
      `no emulator reachable at http://127.0.0.1:${port} (${err instanceof Error ? err.message : String(err)}). ` +
        `Start one with \`agentstore agent dev <entry>\` (default port 5599) and retry.`,
    );
  }
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new CliError(
      typeof body["error"] === "string" ? body["error"] : "signal_failed",
      typeof body["message"] === "string" ? body["message"] : `signal delivery failed with HTTP ${response.status}`,
    );
  }
  io.stdout(`signal "${name}" -> run ${runId}: ${body["delivered"] === true ? "delivered to the waiting step" : "recorded (buffered; no step was waiting)"}`);
  return 0;
}

async function cmdCodegen(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const out = flagValue(parsed, "out");
  const from = flagValue(parsed, "from");
  const ejectFile = flagValue(parsed, "eject");
  if (ejectFile !== undefined) {
    const { outPath, bytes } = await ejectIrFile(path.resolve(cwd, ejectFile), out, { cwd });
    io.stdout(`codegen eject: wrote ${outPath} (${bytes} bytes)`);
    return 0;
  }
  if (from !== undefined) {
    const file = path.resolve(cwd, from);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    } catch {
      throw new CliError(
        "invalid_argument",
        `${file}: --from expects an OpenAPI JSON document in M6 (convert YAML to JSON first; JSON is a valid YAML subset)`,
      );
    }
    const manifest = manifestFromOpenApiJson(raw, file);
    const { writeFileSync } = await import("node:fs");
    const outPath = path.resolve(cwd, out ?? "agentstore.manifest.json");
    writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    io.stdout(`codegen manifest: wrote ${outPath} (${manifest.name} ${manifest.version})`);
    return 0;
  }
  const sub = parsed.positionals[2];
  if (sub === "manifest") {
    const entry = parsed.positionals[3];
    if (entry === undefined) throw new CliError("invalid_argument", "usage: agentstore agent codegen manifest <entry> [--out FILE]");
    const abs = path.resolve(cwd, entry);
    const { outPath, manifest } = await generateManifestFile(abs, out, { cwd });
    io.stdout(`codegen manifest: wrote ${outPath} (${manifest.name} ${manifest.version})`);
    return 0;
  }
  throw new CliError(
    "invalid_argument",
    "usage: agentstore agent codegen manifest <entry> | codegen --from <openapi.json> | codegen --eject <ir.json>",
  );
}

async function cmdInit(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const dir = parsed.positionals[2] ?? ".";
  const langRaw = flagValue(parsed, "lang") ?? "ts";
  if (langRaw !== "ts" && langRaw !== "py") {
    throw new CliError("invalid_argument", `--lang must be ts or py, got ${langRaw}`);
  }
  const result = initAgentProject(dir, langRaw, { force: flagBool(parsed, "force"), cwd });
  for (const name of result.created) io.stdout(`created ${path.join(result.dir, name)}`);
  for (const name of result.overwritten) io.stdout(`overwrote ${path.join(result.dir, name)}`);
  io.stdout(`agent init: scaffold ready in ${result.dir} (run \`agentstore agent doctor\`, then \`agentstore agent dev\`)`);
  return 0;
}

async function cmdDoctor(
  parsed: ParsedArgs,
  io: CliIO,
  deps: CliDeps,
  options: { extended: boolean },
): Promise<number> {
  const json = flagBool(parsed, "json");
  const strict = flagBool(parsed, "strict");
  const extended = options.extended || json || strict;
  const report = await runDoctor({
    probe: deps.probe,
    env: deps.env,
    cwd: deps.cwd ?? process.cwd(),
    ...(extended ? { extendedChecks: true, strict } : {}),
    ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
  });
  if (json) {
    io.stdout(JSON.stringify({ checks: doctorChecks(report), ok: report.ok }, null, 2));
  } else if (extended) {
    io.stdout(formatDoctorChecklist(report));
  } else {
    io.stdout(formatDoctorReport(report));
  }
  return report.ok ? 0 : 1;
}

/* ------------------------- Local Core verbs (ADR-0017) ------------------------- */

function envFor(deps: CliDeps): Record<string, string | undefined> {
  return deps.env ?? process.env;
}

async function cmdLocalStatus(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const json = flagBool(parsed, "json");
  const result = await probeLocalCore(envFor(deps), deps.fetchFn);
  if (result.kind === "not_running") {
    if (json) {
      io.stdout(JSON.stringify({ core: "not_running" }, null, 2));
    } else {
      io.stdout(LOCAL_CORE_NOT_RUNNING_LINE);
    }
    return 3;
  }
  if (result.kind === "error") {
    io.stderr(`error[local_core_error]: ${result.message}`);
    return 1;
  }
  if (json) {
    io.stdout(JSON.stringify({ core: "running", health: result.health, status: result.status }, null, 2));
  } else {
    for (const line of formatLocalStatusHuman(result.health, result.status)) io.stdout(line);
  }
  return 0;
}

async function cmdLocalPair(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const json = flagBool(parsed, "json");
  const tokenEnvName = flagValue(parsed, "token-env");
  if (tokenEnvName === undefined || tokenEnvName.trim().length === 0) {
    io.stderr("usage: agentstore local pair --token-env <VAR> [--cloud-url <url>] [--json]");
    return 2;
  }
  const env = envFor(deps);
  const token = env[tokenEnvName];
  if (token === undefined || token.trim().length === 0) {
    io.stderr(`Environment variable ${tokenEnvName} is not set or empty.`);
    return 2;
  }
  const cloudUrl = flagValue(parsed, "cloud-url");
  const result = await pairLocalCore({
    env,
    token,
    ...(cloudUrl !== undefined && cloudUrl.trim().length > 0 ? { cloudBaseUrl: cloudUrl.trim() } : {}),
    ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
  });
  if (result.kind === "not_running") {
    io.stderr(LOCAL_CORE_NOT_RUNNING_LINE);
    if (json) io.stdout(JSON.stringify({ core: "not_running" }, null, 2));
    return 3;
  }
  if (result.kind === "http_error") {
    io.stderr(`error[${result.code}]: ${result.message} (HTTP ${result.status})`);
    return 1;
  }
  if (json) {
    io.stdout(JSON.stringify({ paired: true, cloudBaseUrl: result.cloudBaseUrl }, null, 2));
  } else {
    io.stdout(`Paired with ${result.cloudBaseUrl}. Token stored locally by Local Core (not shown).`);
  }
  return 0;
}

/**
 * `agentstore local token [--path]` — print the per-install core token
 * file content (+ trailing newline via the stdout sink) to stdout ONLY.
 * SECRET: help warns never to share/commit it. `--path` prints the file
 * path only (safe). Missing/empty file exits 1 with a start hint.
 */
function cmdLocalToken(parsed: ParsedArgs, io: CliIO, deps: CliDeps): number {
  const env = envFor(deps);
  const file = resolveCoreTokenFilePath(env);
  if (flagBool(parsed, "path")) {
    io.stdout(file);
    return 0;
  }
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    io.stderr(
      `error[local_core_token_not_found]: core token file not found at ${file} — start Local Core first (${LOCAL_CORE_START_COMMAND})`,
    );
    return 1;
  }
  const token = content.replace(/[\r\n]+$/, "");
  if (token.trim().length === 0) {
    io.stderr(
      `error[local_core_token_not_found]: core token file at ${file} is empty — start Local Core first (${LOCAL_CORE_START_COMMAND})`,
    );
    return 1;
  }
  io.stdout(token);
  return 0;
}

async function cmdRun(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const entry = requireEntry(parsed.positionals[2], cwd, "Pass an entry: agentstore agent run <entry> --input JSON");
  const input = parseJsonFlag(flagValue(parsed, "input"), "--input") ?? {};
  const emulator = new Emulator({ runsDir: path.join(cwd, ".agentstore", "runs"), loadExisting: false, env: deps.env });
  try {
    const result = await emulator.runSubprocess(entry, input);
    if (result.status === "completed") {
      io.stdout(JSON.stringify(result.output ?? null));
      return 0;
    }
    io.stderr(`run ${result.runId} ${result.status}: ${result.error?.message ?? result.state}`);
    return 1;
  } finally {
    await emulator.stop().catch(() => undefined);
  }
}

/* ------------------------- portal verbs (D7, ADR-0012) ------------------------- */

function portalClientFor(parsed: ParsedArgs, deps: CliDeps): { client: PortalClient; token: string | undefined } {
  const settings = resolvePortalSettings({
    apiUrlFlag: flagValue(parsed, "api-url"),
    tokenFlag: flagValue(parsed, "token"),
    env: deps.env ?? process.env,
  });
  return {
    client: new PortalClient({
      baseUrl: settings.baseUrl,
      token: settings.token,
      ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
    }),
    token: settings.token,
  };
}

function portalCwd(deps: CliDeps): string {
  return deps.cwd ?? process.cwd();
}

function requirePortalArg(value: string | undefined, usage: string): string {
  if (value === undefined || value.length === 0) {
    throw new CliError("invalid_argument", `usage: ${usage}`);
  }
  return value;
}

async function cmdPortalValidate(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const target = requirePortalArg(parsed.positionals[1], "agentstore validate <manifestPath>");
  const { client } = portalClientFor(parsed, deps);
  const result = client.validateManifest(path.resolve(portalCwd(deps), target));
  const bits: string[] = [];
  for (const key of ["slug", "name", "version"] as const) {
    const v = result.manifest[key];
    if (typeof v === "string" && v.length > 0) bits.push(`${key}=${v}`);
  }
  io.stdout(`validate (local): ok ${result.path} — JSON parses${bits.length > 0 ? ` (${bits.join(", ")})` : ""}; server-side validation is authoritative`);
  return 0;
}

async function cmdPortalPack(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const target = requirePortalArg(parsed.positionals[1], "agentstore pack <dir|zip> [--out FILE]");
  const { client } = portalClientFor(parsed, deps);
  const result = client.pack(target, {
    cwd: portalCwd(deps),
    outPath: flagValue(parsed, "out"),
  });
  io.stdout(
    `pack: wrote ${result.zipPath} (${result.bytes.length} bytes, ${result.entries.length} entries, includes agent.json)` +
      (result.manifestSource !== undefined ? ` — manifest source: ${result.manifestSource}` : ""),
  );
  return 0;
}

async function cmdPortalSubmit(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const target = requirePortalArg(parsed.positionals[1], "agentstore submit <zip> --org <organizationId> (--sign-key <pem> | --key-id <id> --signature <base64>)");
  const org = flagValue(parsed, "org");
  if (org === undefined) {
    throw new CliError("invalid_argument", "usage: agentstore submit <zip> --org <organizationId> (--sign-key <pem> | --key-id <id> --signature <base64>)");
  }
  const { client, token } = portalClientFor(parsed, deps);
  const signKey = flagValue(parsed, "sign-key") ?? flagValue(parsed, "sign-key-path");
  const signature = flagValue(parsed, "signature");
  const keyId = flagValue(parsed, "key-id");
  const result = await client.submit(path.resolve(portalCwd(deps), target), {
    orgId: org,
    ...(keyId !== undefined ? { keyId } : {}),
    ...(signature !== undefined ? { signature } : {}),
    ...(signKey !== undefined ? { signKeyPath: path.resolve(portalCwd(deps), signKey) } : {}),
  });
  io.stdout(`submit: ${redactSecret(JSON.stringify(result), token)}`);
  return 0;
}

async function cmdPortalStatus(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const org = flagValue(parsed, "org");
  if (org === undefined) {
    throw new CliError("invalid_argument", "usage: agentstore status [slug] --org <organizationId>");
  }
  const slug = parsed.positionals[1];
  const { client, token } = portalClientFor(parsed, deps);
  const items = await client.status(slug, { orgId: org });
  if (flagBool(parsed, "json")) {
    io.stdout(redactSecret(JSON.stringify({ items }, null, 2), token));
    return 0;
  }
  if (items.length === 0) {
    io.stdout(slug !== undefined ? `status: no releases found for "${slug}" in this organization` : "status: no releases found in this organization");
    return 0;
  }
  for (const item of items) {
    const parts = [
      typeof item["slug"] === "string" ? item["slug"] : "?",
      typeof item["version"] === "string" ? `@${item["version"]}` : "",
      typeof item["state"] === "string" ? `[${item["state"]}]` : "",
      typeof item["updatedAt"] === "string" ? item["updatedAt"] : "",
    ].filter((p) => p.length > 0);
    io.stdout(`status: ${parts.join(" ")}`);
  }
  return 0;
}

async function cmdPortalPreviewLink(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const slug = requirePortalArg(parsed.positionals[1], "agentstore preview-link <slug> --org <organizationId> [--version V]");
  const org = flagValue(parsed, "org");
  if (org === undefined) {
    throw new CliError("invalid_argument", "usage: agentstore preview-link <slug> --org <organizationId> [--version V]");
  }
  const ttlRaw = flagValue(parsed, "ttl-minutes");
  let ttlMinutes: number | undefined;
  if (ttlRaw !== undefined) {
    ttlMinutes = Number(ttlRaw);
    if (!Number.isInteger(ttlMinutes) || ttlMinutes <= 0) {
      throw new CliError("invalid_argument", `--ttl-minutes must be a positive integer, got ${ttlRaw}`);
    }
  }
  const { client, token } = portalClientFor(parsed, deps);
  const version = flagValue(parsed, "version");
  const result = await client.previewLink(slug, {
    orgId: org,
    ...(version !== undefined ? { version } : {}),
    ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
  });
  const previewToken = typeof result["token"] === "string" ? result["token"] : "";
  const expiresAt = typeof result["expiresAt"] === "string" ? result["expiresAt"] : "";
  if (previewToken.length > 0) {
    io.stdout(`preview-link: ${client.baseUrl}/dev/v1/preview/${previewToken}${expiresAt.length > 0 ? ` (expires ${expiresAt})` : ""}`);
  } else {
    io.stdout(`preview-link: ${redactSecret(JSON.stringify(result), token)}`);
  }
  return 0;
}

async function cmdPortalTest(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const slug = requirePortalArg(
    parsed.positionals[1],
    "agentstore test <slug> --org <organizationId> [--task TEXT] (remote playground dry-run; use `agentstore agent test` for the local emulator)",
  );
  const org = flagValue(parsed, "org");
  if (org === undefined) {
    throw new CliError("invalid_argument", "usage: agentstore test <slug> --org <organizationId> [--task TEXT] (remote playground dry-run)");
  }
  const { client, token } = portalClientFor(parsed, deps);
  const task = flagValue(parsed, "task");
  const version = flagValue(parsed, "version");
  const result = await client.remoteTest(slug, {
    orgId: org,
    ...(task !== undefined ? { task } : {}),
    ...(version !== undefined ? { version } : {}),
  });
  io.stdout(`test (remote playground, dry-run): ${redactSecret(JSON.stringify(result), token)}`);
  return 0;
}

const PORTAL_HANDLERS: Record<string, (parsed: ParsedArgs, io: CliIO, deps: CliDeps) => Promise<number>> = {
  validate: cmdPortalValidate,
  pack: cmdPortalPack,
  submit: cmdPortalSubmit,
  status: cmdPortalStatus,
  "preview-link": cmdPortalPreviewLink,
  test: cmdPortalTest,
};

const COMMANDS: Record<string, (parsed: ParsedArgs, io: CliIO, deps: CliDeps) => Promise<number>> = {
  dev: cmdDev,
  test: cmdTest,
  eval: cmdEval,
  "replay-test": cmdReplayTest,
  inspect: cmdInspect,
  replay: cmdReplay,
  signal: cmdSignal,
  codegen: cmdCodegen,
  init: cmdInit,
  doctor: (parsed, io, deps) => cmdDoctor(parsed, io, deps, { extended: false }),
  run: cmdRun,
  upgrade: async (parsed, io, deps) => {
    const targetDir = parsed.positionals[2] ?? deps.cwd ?? process.cwd();
    const codemodRaw = flagValue(parsed, "codemod");
    const result = await runUpgrade({
      targetDir,
      ...(codemodRaw !== undefined
        ? { codemodIds: codemodRaw.split(",").map((s) => s.trim()).filter((s) => s.length > 0) }
        : {}),
      dryRun: flagBool(parsed, "dry-run"),
      io: { stdout: (line: string) => io.stdout(line) },
    });
    io.stdout(
      `upgrade ${result.dryRun ? "(dry-run) " : ""}complete: ${result.changedFiles.length} file(s) changed`,
    );
    return 0;
  },
};

/* ------------------------- interactive harness (v1) ------------------------- */

/**
 * TTY detection seam: explicit deps.isTTY wins. When the caller injected
 * custom IO without a TTY decision, keep the legacy help behaviour so
 * existing injected-IO tests stay green; the real bin (defaultIO) uses
 * process.stdin.isTTY.
 */
function resolveIsTTY(io: CliIO, deps: CliDeps): boolean | undefined {
  if (deps.isTTY !== undefined) return deps.isTTY;
  if (io === defaultIO) return process.stdin.isTTY === true;
  return undefined;
}

async function enterRepl(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const tty = resolveIsTTY(io, deps);
  if (tty === undefined) {
    printHelpRoot(io);
    return 0;
  }
  if (tty !== true) {
    io.stdout("hint: agentstore with no args needs a TTY for the interactive REPL — use `agentstore -p \"<task>\"` for non-interactive runs (see --help).");
    return 2;
  }
  const modeRaw = flagValue(parsed, "mode");
  if (modeRaw !== undefined && !isHarnessMode(modeRaw)) {
    io.stderr(`error[invalid_argument]: --mode must be one of ${HARNESS_MODES.join("|")}, got ${modeRaw}`);
    return 2;
  }
  if (parsed.flags.get("resume") === true) {
    io.stderr("error[invalid_argument]: --resume needs a session id prefix");
    return 2;
  }
  const resumeFlag = flagValue(parsed, "resume");
  const noPersist =
    flagBool(parsed, "no-persist") || (deps.env ?? process.env)["AGENTSTORE_NO_PERSIST"] === "1";
  const agentFlag = flagValue(parsed, "agent");
  return runRepl({
    stdin: deps.stdin ?? process.stdin,
    stdout: deps.stdoutStream ?? process.stdout,
    isTTY: true,
    cwd: deps.cwd ?? process.cwd(),
    ...(agentFlag !== undefined ? { entry: agentFlag } : {}),
    ...(modeRaw !== undefined && isHarnessMode(modeRaw) ? { mode: modeRaw } : {}),
    ...(deps.sessionFactory !== undefined ? { sessionFactory: deps.sessionFactory } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.replHomeDir !== undefined ? { homeDir: deps.replHomeDir } : {}),
    ...(deps.sessionHomeDir !== undefined ? { sessionHome: deps.sessionHomeDir } : {}),
    persist: !noPersist,
    ...(resumeFlag !== undefined ? { resume: resumeFlag } : {}),
    ...(deps.interruptEmitter !== undefined ? { interruptEmitter: deps.interruptEmitter } : {}),
  });
}

async function cmdHarnessServer(io: CliIO, deps: CliDeps): Promise<number> {
  return runHarnessServer({
    input: deps.stdin ?? process.stdin,
    output: deps.stdoutStream ?? process.stdout,
    ...(deps.sessionFactory !== undefined ? { createSessionFn: deps.sessionFactory } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
    stderr: (t) => io.stderr(t),
  });
}

async function cmdPrint(parsed: ParsedArgs, io: CliIO, deps: CliDeps): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const task = flagValue(parsed, "print");
  if (task === undefined || task.trim() === "") {
    io.stderr("usage: agentstore -p \"<task>\" [--agent ENTRY] [--mode plan|ask|edit|auto|restricted] [--output text|json|stream-json] [--max-steps N] [--resume IDPREFIX] [--no-persist]");
    return 2;
  }
  if (parsed.flags.get("resume") === true) {
    io.stderr("error[invalid_argument]: --resume needs a session id prefix");
    return 2;
  }
  const modeRaw = flagValue(parsed, "mode");
  if (modeRaw !== undefined && !isHarnessMode(modeRaw)) {
    io.stderr(`error[invalid_argument]: --mode must be one of ${HARNESS_MODES.join("|")}, got ${modeRaw}`);
    return 2;
  }
  const outputRaw = flagValue(parsed, "output") ?? "text";
  if (outputRaw !== "text" && outputRaw !== "json" && outputRaw !== "stream-json") {
    io.stderr(`error[invalid_argument]: --output must be text|json|stream-json, got ${outputRaw}`);
    return 2;
  }
  let maxSteps: number | undefined;
  const maxStepsRaw = flagValue(parsed, "max-steps");
  if (maxStepsRaw !== undefined) {
    const parsedSteps = Number(maxStepsRaw);
    if (!Number.isInteger(parsedSteps) || parsedSteps <= 0) {
      io.stderr(`error[invalid_argument]: --max-steps must be a positive integer, got ${maxStepsRaw}`);
      return 2;
    }
    maxSteps = parsedSteps;
  }
  const agentFlag = flagValue(parsed, "agent");
  const resolution = resolveHarnessEntry(agentFlag, cwd);
  if (resolution.chosen === null) {
    io.stderr(
      agentFlag !== undefined && agentFlag !== ""
        ? `error[entry_not_found]: entry not found: ${agentFlag}`
        : `error[entry_not_found]: no agent entry found under ${cwd} (looked under agents/flagship and agent.ts-style candidates). found: ${resolution.candidates.length > 0 ? resolution.candidates.join(", ") : "none"}. Pass --agent <entry>.`,
    );
    return 2;
  }
  let mode: HarnessMode = (modeRaw !== undefined && isHarnessMode(modeRaw) ? modeRaw : "ask");
  const env = deps.env ?? process.env;
  // Home trust store only (D-04): an in-repo .agentstore/trust.json is
  // never honored here. Home resolution mirrors the session home below
  // (explicit deps homes win, else $AGENTSTORE_HOME / ~/.agentstore).
  const trust = readTrust(cwd, env, deps.sessionHomeDir ?? deps.replHomeDir);
  if (trust !== null && !trust.trusted) {
    mode = "restricted";
    io.stderr("notice: project not trusted — restricted mode; approvals denied. Run interactively to trust.");
  }
  const resumeFlag = flagValue(parsed, "resume");
  const noPersist = flagBool(parsed, "no-persist") || env["AGENTSTORE_NO_PERSIST"] === "1";
  const sessionHome = deps.sessionHomeDir ?? deps.replHomeDir ?? resolveAgentstoreHome(env);
  return runHeadless({
    task,
    entry: resolution.chosen,
    cwd,
    mode,
    output: outputRaw,
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(deps.sessionFactory !== undefined ? { sessionFactory: deps.sessionFactory } : {}),
    env,
    sessionHome,
    persist: !noPersist,
    ...(resumeFlag !== undefined ? { resume: resumeFlag } : {}),
    io: { stdout: (t) => io.stdout(t), stderr: (t) => io.stderr(t) },
  });
}

/** CLI entry (exported for tests; argv excludes node/script). */
export async function main(argv: readonly string[], io: CliIO = defaultIO, deps: CliDeps = {}): Promise<number> {
  try {
    if (argv.length === 0) {
      return enterRepl(parseArgs([]), io, deps);
    }
    const parsed = parseArgs(argv);
    const top = parsed.positionals[0];
    if (top === undefined) {
      if (flagBool(parsed, "help") || flagBool(parsed, "h")) {
        printHelpRoot(io);
        return 0;
      }
      if (flagBool(parsed, "version") || flagBool(parsed, "v")) {
        io.stdout(`agentstore ${VERSION}`);
        return 0;
      }
      if (parsed.flags.has("print")) return cmdPrint(parsed, io, deps);
      if (
        flagValue(parsed, "agent") !== undefined ||
        flagValue(parsed, "mode") !== undefined ||
        flagValue(parsed, "resume") !== undefined ||
        parsed.flags.has("resume") ||
        parsed.flags.has("no-persist")
      ) {
        return enterRepl(parsed, io, deps);
      }
      printHelpRoot(io);
      return 0;
    }
    if (top === "--help" || top === "-h" || top === "help") {
      printHelpRoot(io);
      return 0;
    }
    if (top === "--version" || top === "-v" || top === "version" || top === "--v") {
      io.stdout(`agentstore ${VERSION}`);
      return 0;
    }
    if (PORTAL_VERBS.has(top)) {
      if (flagBool(parsed, "help") || flagBool(parsed, "h")) {
        io.stdout(portalVerbHelp(top));
        return 0;
      }
      const portalHandler = PORTAL_HANDLERS[top];
      if (portalHandler !== undefined) return await portalHandler(parsed, io, deps);
      io.stderr(`error[unknown_command]: unknown portal command "${top}".`);
      return 1;
    }
    if (top === "local") {
      const localSub = parsed.positionals[1];
      if (localSub === undefined || localSub === "help") {
        io.stdout(HELP_LOCAL);
        return 0;
      }
      if (flagBool(parsed, "help") || flagBool(parsed, "h")) {
        io.stdout(helpForLocal(localSub));
        return 0;
      }
      if (localSub === "status") return await cmdLocalStatus(parsed, io, deps);
      if (localSub === "pair") return await cmdLocalPair(parsed, io, deps);
      if (localSub === "token") return cmdLocalToken(parsed, io, deps);
      io.stderr(`error[unknown_command]: unknown local command "${localSub}". Known: status, pair, token.`);
      return 1;
    }
    if (top === "doctor") {
      if (flagBool(parsed, "help") || flagBool(parsed, "h")) {
        io.stdout(helpFor("doctor"));
        return 0;
      }
      return await cmdDoctor(parsed, io, deps, { extended: true });
    }
    if (top === "harness-server") {
      if (flagBool(parsed, "help") || flagBool(parsed, "h")) {
        io.stdout(HELP_HARNESS_SERVER);
        return 0;
      }
      return await cmdHarnessServer(io, deps);
    }
    if (top !== "agent") {
      io.stderr(`error[unknown_command]: unknown command "${top}". Authoring commands live under \`agentstore agent ...\` (try --help).`);
      return 1;
    }
    const sub = parsed.positionals[1];
    if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
      printHelpRoot(io);
      return 0;
    }
    if (flagBool(parsed, "help") || parsed.positionals.includes("--help")) {
      io.stdout(helpFor(sub));
      return 0;
    }
    const handler = COMMANDS[sub];
    if (handler === undefined) {
      io.stderr(
        `error[unknown_command]: unknown agent command "${sub}". Known: ${AGENT_COMMANDS.join(", ")}.`,
      );
      return 1;
    }
    return await handler(parsed, io, deps);
  } catch (err) {
    if (err instanceof CliError) {
      io.stderr(`error[${err.code}]: ${err.message}`);
      return 1;
    }
    io.stderr(`error[internal]: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const isMain = (() => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    const stripExt = (p: string): string => p.replace(/\.(ts|js|mjs|mts|cts)$/, "");
    const selfPath = stripExt(fileURLToPath(import.meta.url));
    const entryPath = stripExt(path.resolve(entry));
    if (selfPath === entryPath) return true;
    // Bin shims invoke this file by name; symlinks keep the basename.
    return path.basename(selfPath) === path.basename(entryPath);
  } catch {
    return false;
  }
})();

if (isMain) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
