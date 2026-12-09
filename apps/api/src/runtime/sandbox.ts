import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

/**
 * WSL2 sandbox runner (M13, ADR-0004): code-kind agent entrypoints run
 * inside throwaway WSL2 Ubuntu processes with:
 *  - dropped privileges (setpriv to nobody; never root for payload)
 *  - mount namespace with host drives hidden (tmpfs over /mnt/c)
 *  - PID namespace (daemonized children die with the parent)
 *  - isolated network namespace (unshare -n; loopback only)
 *  - scrubbed environment (env -i; no host keys/tokens)
 *  - hard wall-clock timeout (SIGKILL after grace) + proc/file limits
 *  - capped output
 * Files are written into a per-run temp dir that is always removed.
 * Protocol v1 (documented subset of ARP): the entrypoint reads
 * ./input.json ({task}) and writes stdout lines; JSON frames
 * {"type":"final","text":…} are honored, other lines are output text.
 * If WSL2 is unavailable the runner fails honestly (sandbox_unavailable).
 * Residual: binfmt interop is hidden by the /mnt mount; kernel-level
 * escapes are out of scope for this layer (see security review).
 */

export class SandboxUnavailableError extends Error {
  readonly code = "sandbox_unavailable" as const;
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

export interface SandboxFile {
  path: string;
  content: string;
}

export interface SandboxResult {
  status: "completed" | "failed" | "timeout";
  stdout: string;
  stderr: string;
  outputText: string;
  durationMs: number;
  truncated: boolean;
}

const MAX_OUTPUT_BYTES = 256 * 1024;

interface SpawnResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

/** spawn with stdin input, hard timeout kill, and capped capture. */
function spawnAsync(
  file: string,
  args: string[],
  opts: { input?: string; timeoutMs: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
): Promise<SpawnResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, {
      env: opts.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let total = 0;
    let errTotal = 0;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);

    child.stdout.on("data", (c: Buffer) => {
      total += c.byteLength;
      if (total <= opts.maxBuffer) outChunks.push(c);
    });
    child.stderr.on("data", (c: Buffer) => {
      errTotal += c.byteLength;
      if (errTotal <= opts.maxBuffer) errChunks.push(c);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        code,
        timedOut,
      });
    });

    if (opts.input !== undefined) {
      child.stdin.on("error", () => {
        // EPIPE: the child closed stdin early. The exit code and captured
        // output still decide the result, so there is nothing to recover.
      });
      child.stdin.write(opts.input);
    }
    child.stdin.end();
  });
}

function wslArgs(script: string): string[] {
  return ["-d", "Ubuntu", "-u", "root", "--", "bash", "-lc", script];
}

async function wslExec(script: string, input?: string, timeoutMs = 30_000): Promise<{ stdout: string; stderr: string }> {
  try {
    const res = await spawnAsync("wsl.exe", wslArgs(script), {
      input,
      timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES * 4,
      env: { PATH: "C:\\Windows\\System32;C:\\Windows" },
    });
    return { stdout: res.stdout, stderr: res.stderr };
  } catch (e) {
    if (e && (e as { code?: string }).code === "ENOENT") {
      throw new SandboxUnavailableError("WSL2 is not available on this host.");
    }
    throw e;
  }
}

/**
 * The entrypoint is spliced into a root `bash -c` script, so it must be
 * validated by the runner itself — trusting the caller would allow command
 * injection if any writer other than the archive parser supplies the path.
 */
function assertSafeEntrypoint(entrypointPath: string): void {
  if (
    !/^entrypoint\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(entrypointPath) ||
    entrypointPath.includes("..")
  ) {
    throw new SandboxUnavailableError(`unsafe sandbox entrypoint ${entrypointPath}`);
  }
}

/** Byte-accurate cap: a JS string slice can retain more than maxBytes UTF-8. */
function capUtf8Bytes(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return { text: value, truncated: false };
  return { text: Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8"), truncated: true };
}

export async function runInWslSandbox(input: {
  files: SandboxFile[];
  entrypointPath: string;
  task: string;
  wallSeconds?: number;
}): Promise<SandboxResult> {
  assertSafeEntrypoint(input.entrypointPath);
  const wall = Math.min(Math.max(input.wallSeconds ?? 30, 1), 120);
  const dir = `/tmp/agentstore-sandbox-${randomBytes(6).toString("hex")}`;
  const started = Date.now();
  let truncated = false;

  try {
    await wslExec(`mkdir -p ${dir}`);
    for (const file of input.files) {
      if (!/^[A-Za-z0-9._/-]+$/.test(file.path) || file.path.includes("..")) {
        throw new SandboxUnavailableError(`unsafe sandbox path ${file.path}`);
      }
      const parent = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
      const target = `${dir}/${file.path}`;
      if (parent) await wslExec(`mkdir -p ${dir}/${parent}`);
      await wslExec(`cat > ${target}`, file.content);
    }
    await wslExec(
      `cat > ${dir}/input.json`,
      JSON.stringify({ task: input.task }),
    );
    await wslExec(`chmod -R a+rwX ${dir}`);

    const inner = [
      `mount -t tmpfs tmpfs /mnt/c 2>/dev/null;`,
      `ulimit -u 64 -f 10240 2>/dev/null;`,
      `exec setpriv --reuid=65534 --regid=65534 --clear-groups env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=${dir} timeout -k 2s ${wall}s node ${input.entrypointPath}`,
    ].join(" ");
    // `ip link ...; true` runs in a subshell so a failed loopback-up
    // cannot break the && chain into unshare.
    const runScript = `cd ${dir} && (ip link set lo up 2>/dev/null; true) && exec unshare -m -n -p -f bash -c '${inner}'`;

    let stdout = "";
    let stderr = "";
    let exitCode: number | null = null;
    let timedOut = false;
    try {
      const res = await spawnAsync("wsl.exe", wslArgs(runScript), {
        timeoutMs: (wall + 10) * 1000,
        maxBuffer: MAX_OUTPUT_BYTES * 4,
        env: { PATH: "C:\\Windows\\System32;C:\\Windows" },
      });
      stdout = res.stdout;
      stderr = res.stderr;
      exitCode = res.code;
      // GNU timeout(1) exits 124 on the TERM path and 137 after its SIGKILL.
      timedOut = res.timedOut || res.code === 124 || res.code === 137;
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") {
        throw new SandboxUnavailableError("WSL2 is not available on this host.");
      }
      throw e;
    }

    const stdoutCap = capUtf8Bytes(stdout, MAX_OUTPUT_BYTES);
    const stderrCap = capUtf8Bytes(stderr, MAX_OUTPUT_BYTES);
    stdout = stdoutCap.text;
    stderr = stderrCap.text;
    truncated = stdoutCap.truncated || stderrCap.truncated;

    const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
    let outputText = stdout.trim();
    for (const line of lines) {
      try {
        const frame = JSON.parse(line) as { type?: string; text?: string };
        if (frame.type === "final" && typeof frame.text === "string") outputText = frame.text;
      } catch {
        // plain text line: part of output
      }
    }

    // A non-zero exit is a failure even when the payload printed a final
    // frame first; previously such runs were reported as completed and paid.
    const failed = !timedOut && (exitCode !== 0 || (stderr.trim().length > 0 && outputText.length === 0));
    return {
      status: timedOut ? "timeout" : failed ? "failed" : "completed",
      stdout,
      stderr,
      outputText,
      durationMs: Date.now() - started,
      truncated,
    };
  } finally {
    await wslExec(`rm -rf ${dir}`).catch(() => undefined);
  }
}
