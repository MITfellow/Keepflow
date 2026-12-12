/**
 * CLI argument parsing + help text (M6 CLI).
 * Hand-rolled on purpose: no new dependency for ~30 lines of parsing.
 * Supports `--flag value`, `--flag=value`, and boolean `--flag`.
 */

import { CliError } from "./errors.js";

export interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | true>;
}

/** Flags that never consume the following token as a value. */
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["help", "h", "version", "v", "force", "json", "dry-run", "strict", "no-persist", "path"]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "-p") {
      const next = argv[i + 1];
      if (next !== undefined) {
        flags.set("print", next);
        i += 1;
      } else {
        flags.set("print", true);
      }
      continue;
    }
    if (arg.startsWith("-p=")) {
      flags.set("print", arg.slice(3));
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const withEq = arg.indexOf("=");
    if (withEq !== -1) {
      flags.set(arg.slice(2, withEq), arg.slice(withEq + 1));
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (!BOOLEAN_FLAGS.has(name) && next !== undefined && !next.startsWith("--") && !flags.has(name)) {
      flags.set(name, next);
      i += 1;
    } else {
      flags.set(name, true);
    }
  }
  return { positionals, flags };
}

export function flagValue(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function flagBool(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags.has(name);
}

export function parsePort(parsed: ParsedArgs, fallback: number, flag = "port"): number {
  const raw = flagValue(parsed, flag);
  if (raw === undefined) return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CliError("invalid_argument", `invalid --${flag} ${raw}: expected an integer 1-65535`);
  }
  return port;
}

/** Parse a JSON flag value with a labelled error. */
export function parseJsonFlag(raw: string | undefined, label: string): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    throw new CliError("invalid_argument", `${label} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export const VERSION = "0.0.0";

export const HELP_ROOT = `agentstore ${VERSION} — AgentStore CLI

Authoring commands live under the "agent" group (ADR-0012). Portal
commands (validate, pack, submit, status, preview-link, test) are the
remote /dev/v1 surface (portal D7) — top-level "test" is a remote
playground dry-run, never the local emulator.

Usage:
  agentstore agent <command> [options]
  agentstore <validate|pack|submit|status|preview-link|test> [options]
  agentstore local <status|pair|token> [options]
  agentstore doctor [--json] [--strict]
  agentstore [--agent ENTRY] [--mode plan|ask|edit|auto|restricted] [--no-persist]
  agentstore -p "<task>" [--agent ENTRY] [--mode M] [--output text|json|stream-json] [--max-steps N] [--resume IDPREFIX] [--no-persist]
  agentstore --help | --version

Interactive harness (local in-process emulator, harness v1):
  agentstore                                  REPL session on a TTY (no args);
                                              non-TTY stdin prints a hint, exit 2
  agentstore -p "<task>" ...                  headless one-shot task; approvals denied
                                              (remembered scopes in ask/edit/auto still
                                              apply; auto never trusts agent risk labels);
                                              exit 0 ok, 1 failed, 2 usage,
                                              3 approval-blocked, 4 step budget exceeded
  Sessions (ADR-0019): tasks are saved to JSONL sessions under
  $AGENTSTORE_HOME/sessions (default ~/.agentstore/sessions); the REPL
  resumes the latest session for the folder (/threads, /resume, /new,
  /rename). -p creates a session or resumes one with --resume
  <id-prefix> (JSON output reports sessionId). --no-persist (or
  AGENTSTORE_NO_PERSIST=1) saves nothing.

Portal commands (remote /dev/v1; --api-url/--token or
$AGENTSTORE_API_URL/$AGENTSTORE_TOKEN):
  validate <manifestPath>                 local JSON check only (labelled)
  pack <dir|zip> [--out FILE]             local ZIP with agent.json at root
  submit <zip> --org ID (--sign-key PEM | --key-id ID --signature B64)
  status [slug] --org ID                  list org releases (filtered)
  preview-link <slug> --org ID [--version V]
  test <slug> --org ID [--task TEXT]      remote playground dry-run

Local Core commands (loopback daemon, $LOCAL_CORE_URL or
http://127.0.0.1:4317; ADR-0017):
  local status [--json]                   probe Local Core health/status
  local pair --token-env VAR [--cloud-url URL] [--json]
                                          pair via a token read from env VAR
  local token [--path]                    print the per-install core token
                                          (SECRET — never share or commit);
                                          --path prints the file path only
  doctor [--json] [--strict]              node/cloud/Local Core/token checks

Agent commands:
  dev [entry] [--port N] [--input JSON]   local emulator + Dev Console
  test [entry] [--input JSON] [--signal NAME] [--data JSON]
                                          emulator hello + crash-resilience smoke
  eval <suite.json|yaml> [--entry FILE]   deterministic eval suite
  replay-test [--corpus DIR]              replay arp-spec goldens (GT-1..16)
  inspect <runId|bundle.jsonl> [--json]   step-tree + cost summary of a run
  replay <bundle> [--port N]              Dev Console in read-only replay mode
  signal <runId> <name> --data JSON [--port N]
                                          deliver a signal to a running emulator
  codegen manifest <entry> [--out FILE]   agentstore.manifest.json from an entry
  codegen --from <openapi.json> [--out FILE]
  codegen --eject <ir.json> [--out FILE]  Studio IR -> TS skeleton (when available)
  init [dir] [--lang ts|py] [--force]     scaffold an agent project
  doctor                                  environment checks (node/python/go/db/goldens)
  run <entry> --input JSON                one-shot run, prints output JSON

Run "agentstore agent <command> --help" for command detail.`;

export const HELP_AGENT = HELP_ROOT;

export const HELP_LOCAL = `agentstore local <status|pair|token> [options]

Local Core companion commands (ADR-0017). The core URL comes from
$LOCAL_CORE_URL (default http://127.0.0.1:4317).

  status [--json]                         GET /v1/health then /v1/status.
                                          Not running exits 3 and prints the
                                          start command (never fake-paired).
  pair --token-env VAR [--cloud-url URL] [--json]
                                          Token is read from environment
                                          variable VAR (never argv, never
                                          printed) and POSTed to /v1/pair.
                                          Missing env var exits 2; a down
                                          core exits 3.
  token [--path]                          Print the per-install core token
                                          file content (plus a trailing
                                          newline) to stdout ONLY. This
                                          token is a SECRET credential:
                                          never share it, never commit it,
                                          never paste it into issues. The
                                          file lives in the core data dir
                                          ($LOCAL_CORE_DATA_DIR, else the
                                          platform default); --path prints
                                          the file path only (safe). A
                                          missing file exits 1 with a hint
                                          to start Local Core first.`;

export function helpForLocal(subcommand: string | undefined): string {
  switch (subcommand) {
    case "status":
      return `agentstore local status [--json]

Probes the Local Core at $LOCAL_CORE_URL (default http://127.0.0.1:4317):
GET /v1/health then GET /v1/status (2 s timeouts). Human output shows
version/uptime, paired yes/no, cloud reachability, and the local-agent
count. --json prints {core:"running", health, status}. When the core is
not running it prints the start command and exits 3 (--json:
{core:"not_running"}).`;
    case "pair":
      return `agentstore local pair --token-env <VAR> [--cloud-url <url>] [--json]

Reads the portal token from environment variable <VAR> (missing or
empty exits 2; the value is never printed) and POSTs {token,
cloudBaseUrl?} to the Local Core /v1/pair with header
x-agentstore-core: 1 (5 s timeout). A down core exits 3 with the start
command; a 4xx from the core prints its code and message and exits 1.
--json prints {paired:true, cloudBaseUrl}.`;
    case "token":
      return `agentstore local token [--path]

Prints the per-install Local Core token (core-token.txt in the core
data dir: $LOCAL_CORE_DATA_DIR, else %LOCALAPPDATA%\\AgentStore\\local-core
on Windows, ~/Library/Application Support/AgentStore/local-core on
macOS, ~/.local/share/agentstore-local-core on Linux) plus a trailing
newline to stdout ONLY. SECRET: never share it, never commit it.
--path prints only the file path (safe to share). Missing/empty file
exits 1 with a hint to start Local Core first.`;
    default:
      return HELP_LOCAL;
  }
}

export function helpFor(command: string): string {
  switch (command) {
    case "dev":
      return `agentstore agent dev [entry] [--port N] [--input JSON]

Starts the local emulator (127.0.0.1 only, no auth — never expose it)
and the Dev Console at http://127.0.0.1:5599 (override with --port).
The entry (default: discovered agent.ts) runs as a tsx subprocess.
File changes restart the agent subprocess as a FRESH run: emulator
memory/artifact stores persist in-process, prior run histories remain
as separate .agentstore/runs/<runId>.jsonl files; this is not in-place
hot reload of a parked run. Ctrl-C stops everything cleanly.`;
    case "test":
      return `agentstore agent test [entry] [--input JSON] [--signal NAME] [--data JSON]

Loads the entry's exported agent definition (in-process when a TS
loader is present, else subprocess) and runs: (1) a hello smoke run;
(2) a crash-resilience sample — fence mid-run, resume by history
replay, require the same output with no duplicated tool effect.
When @agentstore/test is available at runtime its createHarness hello
is preferred; otherwise the emulator smoke runs and says so.`;
    case "eval":
      return `agentstore agent eval <suite.json|suite.yaml> [--entry FILE] [--timeout-ms N]

Suite JSON: {name, cases:[{name, input, expectOutputContains?,
expectOutputEquals?, expectToolCalls?: string[], expectStatus?,
modelResponses?: string[], signals?: [{name, payload?, afterMs?}]}]}.
Each case is an emulator run with a deterministic fake (or per-case
scripted) model. Prints a JSON summary {passed, failed, cases[]} and
exits non-zero on any failure. YAML suites need a resolvable YAML
parser; JSON (a valid YAML subset) always works in M6.`;
    case "replay-test":
      return `agentstore agent replay-test [--corpus DIR]

Replays arp-spec golden scenarios (GT-1..GT-13, GT-15, GT-16) through
the ScriptedHost simulator for self-consistency. Default corpus:
packages/arp-spec/goldens. Exits non-zero when any golden fails.`;
    case "inspect":
      return `agentstore agent inspect <runId|bundle.jsonl|bundle.json> [--json]

Loads a recorded run (from .agentstore/runs/<runId>.jsonl) or a bundle
file and prints a step-tree summary plus cost totals. Secret-looking
keys are redacted in the output.`;
    case "replay":
      return `agentstore agent replay <bundle> [--port N]

Launches the Dev Console in read-only replay mode over a bundle's
events (scrubber, step tree, UI preview). Signals/approvals answer 409.`;
    case "signal":
      return `agentstore agent signal <runId> <name> --data JSON [--port N]

Delivers a signal to a run parked in a running emulator (default
http://127.0.0.1:5599). --data defaults to null. Errors honestly when
no emulator is reachable — start one with \`agentstore agent dev\`.`;
    case "codegen":
      return `agentstore agent codegen manifest <entry> [--out FILE]
agentstore agent codegen --from <openapi.json> [--out FILE]
agentstore agent codegen --eject <ir.json> [--out FILE]

manifest: emits agentstore.manifest.json from the entry's exported
agent definition (name/version/tool names + JSON input/output schemas).
--from: minimal OpenAPI JSON -> manifest (JSON only in M6; YAML
documents must be converted to JSON first).
--eject: Studio IR JSON -> TS skeleton via the studio-interpreter when
it has landed; typed error until then.`;
    case "init":
      return `agentstore agent init [dir] [--lang ts|py] [--force]

Scaffolds an agent project (agent entry + manifest + test stub +
README). Refuses to overwrite existing files unless --force. Does not
install dependencies. --lang defaults to ts.`;
    case "doctor":
      return `agentstore doctor [--json] [--strict]
agentstore agent doctor [--json] [--strict]

Base checks: node >= 22 (required), python3.11 presence, go presence,
DATABASE_URL reachability (bounded TCP probe, skipped when unset),
arp-spec goldens presence, MODEL_API_KEY presence.
Extended checks (top-level doctor, or agent doctor with --json/--strict):
cloud API GET {AGENTSTORE_API_URL|http://127.0.0.1:8080}/readyz
(required), Local Core health at $LOCAL_CORE_URL (required only with
--strict; absent is a warning otherwise), AGENTSTORE_TOKEN presence
(value never shown). Human extended output is an ok/warn/fail
checklist; --json prints {checks:[{name,status,detail}], ok}. Exits 1
when a required check fails.`;
    case "run":
      return `agentstore agent run <entry> --input JSON

One-shot: starts the emulator ephemerally, executes the agent once as
a tsx subprocess, prints the output JSON, and exits (0 on completion,
1 otherwise). --input defaults to {}.`;
    default:
      return HELP_ROOT;
  }
}

export const PORTAL_VERBS = new Set([
  "validate", "pack", "submit", "status", "preview-link", "test",
]);

export const AGENT_COMMANDS = [
  "dev", "test", "eval", "replay-test", "inspect", "replay",
  "signal", "codegen", "init", "doctor", "run", "upgrade",
] as const;
