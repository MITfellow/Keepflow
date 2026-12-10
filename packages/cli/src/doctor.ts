/**
 * `agentstore agent doctor` probes (M6 CLI).
 *
 * Probes are injectable for tests: `probe(cmd, args)` returns exit code +
 * captured output. The default spawns short-lived processes with a
 * timeout; nothing here starts a server or touches the network except an
 * optional bounded TCP connect to DATABASE_URL's host (no credentials
 * sent, 1.5 s cap).
 */
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { repoPath } from "./load-agent.js";

export interface ProbeResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ProbeFn = (cmd: string, args: readonly string[]) => Promise<ProbeResult>;

export type DoctorStatus = "ok" | "warn" | "missing" | "error" | "skipped";

export interface DoctorRow {
  name: string;
  status: DoctorStatus;
  detail: string;
  required: boolean;
}

export interface DoctorReport {
  rows: DoctorRow[];
  ok: boolean;
}

export const defaultProbe: ProbeFn = (cmd, args) =>
  new Promise((resolve) => {
    const child = spawn(cmd, [...args], { shell: false });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 5000);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => { stdout += c; });
    child.stderr?.on("data", (c: string) => { stderr += c; });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "";
}

async function probeVersion(probe: ProbeFn, candidates: ReadonlyArray<readonly [string, string[]]>): Promise<{ ok: boolean; detail: string; exact311?: boolean }> {
  for (const [cmd, args] of candidates) {
    const result = await probe(cmd, args);
    if (result.code === 0) {
      const detail = firstLine(result.stdout) || firstLine(result.stderr) || `${cmd} present`;
      return { ok: true, detail, exact311: /3\.11/.test(detail) };
    }
  }
  return { ok: false, detail: candidates.map(([c]) => c).join(" / ") };
}

async function checkDatabaseUrl(env: Record<string, string | undefined>): Promise<{ status: DoctorStatus; detail: string }> {
  const urlText = env["DATABASE_URL"];
  if (urlText === undefined || urlText.trim() === "") {
    return { status: "skipped", detail: "DATABASE_URL not set (local emulator does not need it)" };
  }
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    return { status: "error", detail: "DATABASE_URL is set but is not a parseable URL" };
  }
  const host = url.hostname;
  const port = url.port === "" ? 5432 : Number(url.port);
  if (host === "") return { status: "error", detail: "DATABASE_URL has no host" };
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1500 });
    const done = (status: DoctorStatus, detail: string): void => {
      socket.destroy();
      resolve({ status, detail });
    };
    socket.once("connect", () => done("ok", `${host}:${port} reachable`));
    socket.once("timeout", () => done("error", `${host}:${port} connection timed out after 1.5s`));
    socket.once("error", (err) => done("error", `${host}:${port} unreachable: ${err.message}`));
  });
}

export function findGoldensDir(cwd: string): string | null {
  const fromRepo = repoPath("packages/arp-spec/goldens");
  if (fromRepo !== null && existsSync(fromRepo)) return fromRepo;
  let dir = path.resolve(cwd);
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(dir, "packages", "arp-spec", "goldens");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export interface DoctorDeps {
  probe?: ProbeFn;
  env?: Record<string, string | undefined>;
  cwd?: string;
  nodeVersion?: string;
}

export async function runDoctor(deps: DoctorDeps = {}): Promise<DoctorReport> {
  const probe = deps.probe ?? defaultProbe;
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const rows: DoctorRow[] = [];

  // Node: the only required check (engines node 22.x).
  const nodeDetail = deps.nodeVersion ?? process.version;
  const majorMatch = /^v?(\d+)\./.exec(nodeDetail);
  const major = majorMatch !== null ? Number(majorMatch[1]) : 0;
  rows.push({
    name: "node",
    status: major >= 22 ? "ok" : "error",
    detail: `${nodeDetail}${major >= 22 ? "" : " (need >= 22; package engines pin 22.x)"}`,
    required: true,
  });

  // Python 3.11 (non-required in M6: TS path works without it).
  const python = await probeVersion(probe, [
    ["python3.11", ["--version"]],
    ["py", ["-3.11", "--version"]],
    ["python3", ["--version"]],
    ["python", ["--version"]],
  ]);
  rows.push({
    name: "python3.11",
    status: python.ok ? (python.exact311 === true ? "ok" : "warn") : "missing",
    detail: python.ok
      ? python.exact311 === true
        ? python.detail
        : `${python.detail} (found, but not 3.11; sdk-py may need adjustments)`
      : "not found (tried python3.11, py -3.11, python3, python)",
    required: false,
  });

  // Go (non-required proof client).
  const go = await probeVersion(probe, [["go", ["version"]]]);
  rows.push({
    name: "go",
    status: go.ok ? "ok" : "missing",
    detail: go.ok ? go.detail : "go not found on PATH",
    required: false,
  });

  // DATABASE_URL reachability (optional for the local emulator).
  const db = await checkDatabaseUrl(env);
  rows.push({ name: "database-url", status: db.status, detail: db.detail, required: false });

  // arp-spec goldens (replay-test corpus).
  const goldens = findGoldensDir(cwd);
  if (goldens === null) {
    rows.push({ name: "arp-spec-goldens", status: "missing", detail: "packages/arp-spec/goldens not found from cwd or repo", required: false });
  } else {
    const count = readdirSync(goldens).filter((f) => /^gt-.*\.json$/.test(f)).length;
    rows.push({
      name: "arp-spec-goldens",
      status: count > 0 ? "ok" : "warn",
      detail: `${goldens} (${count} golden file(s))`,
      required: false,
    });
  }

  // MODEL_API_KEY presence decides the emulator model banner; report only.
  rows.push({
    name: "model-provider",
    status: env["MODEL_API_KEY"] ? "ok" : "warn",
    detail: env["MODEL_API_KEY"]
      ? "MODEL_API_KEY set — emulator will use the apps/api OpenAI-compatible provider"
      : "MODEL_API_KEY not set — emulator uses the labelled dev-fake model",
    required: false,
  });

  const ok = rows.filter((r) => r.required).every((r) => r.status === "ok");
  return { rows, ok };
}

/** Render the doctor table as aligned plain text. */
export function formatDoctorReport(report: DoctorReport): string {
  const nameW = Math.max("check".length, ...report.rows.map((r) => r.name.length));
  const statusW = Math.max("status".length, ...report.rows.map((r) => r.status.length));
  const lines = [
    `${"check".padEnd(nameW)}  ${"status".padEnd(statusW)}  detail`,
    `${"-".repeat(nameW)}  ${"-".repeat(statusW)}  ------`,
    ...report.rows.map(
      (r) => `${r.name.padEnd(nameW)}  ${r.status.padEnd(statusW)}  ${r.detail}${r.required ? "  [required]" : ""}`,
    ),
    report.ok ? "doctor: required checks pass" : "doctor: REQUIRED CHECKS FAILED (see node row)",
  ];
  return lines.join("\n");
}
