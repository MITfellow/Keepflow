import { describe, expect, it, vi } from "vitest";
import { runInWslSandbox, SandboxUnavailableError } from "./sandbox.js";

// WSL2 process startup + wall-clock tests legitimately exceed 5s.
vi.setConfig({ testTimeout: 30_000 });

/**
 * WSL2 sandbox runner: real execution inside an isolated network namespace
 * with a scrubbed environment. Probe at collection time so `skipIf` reports
 * SKIPPED when WSL2 is unavailable — an early `return` inside each test
 * reported PASS while executing nothing.
 */
async function probeAvailable(): Promise<boolean> {
  try {
    const probe = await runInWslSandbox({
      files: [{ path: "entrypoint/main.js", content: "console.log('probe-ok')" }],
      entrypointPath: "entrypoint/main.js",
      task: "probe",
      wallSeconds: 10,
    });
    return probe.outputText.includes("probe-ok");
  } catch (e) {
    if (e instanceof SandboxUnavailableError) return false;
    throw e;
  }
}

const available = await probeAvailable();

describe("WSL2 sandbox runner", () => {
  it("rejects an entrypoint path that could alter the root shell command", async () => {
    await expect(runInWslSandbox({
      files: [{ path: "entrypoint/main.js", content: "console.log('x')" }],
      entrypointPath: "entrypoint/main.js; touch /tmp/pwned",
      task: "probe",
    })).rejects.toMatchObject({ code: "sandbox_unavailable" });
  });

  it.skipIf(!available)("runs entrypoint code and returns its output", async () => {
    const res = await runInWslSandbox({
      files: [
        {
          path: "entrypoint/main.js",
          content: `
            const fs = require("fs");
            const input = JSON.parse(fs.readFileSync("input.json", "utf8"));
            console.log(JSON.stringify({ type: "final", text: "done:" + input.task }));
          `,
        },
      ],
      entrypointPath: "entrypoint/main.js",
      task: "summarize the inbox",
      wallSeconds: 15,
    });
    expect(res.status).toBe("completed");
    expect(res.outputText).toBe("done:summarize the inbox");
  });

  it.skipIf(!available)("environment is scrubbed (no host secrets leak in)", async () => {
    process.env.AGENTSTORE_SENTINEL_SECRET = "should-never-appear";
    try {
      const res = await runInWslSandbox({
        files: [
          {
            path: "entrypoint/main.js",
            content: `console.log(Object.keys(process.env).join(","))`,
          },
        ],
        entrypointPath: "entrypoint/main.js",
        task: "env check",
        wallSeconds: 15,
      });
      expect(res.stdout).not.toContain("AGENTSTORE_SENTINEL_SECRET");
      expect(res.stdout).not.toContain("should-never-appear");
    } finally {
      delete process.env.AGENTSTORE_SENTINEL_SECRET;
    }
  });

  it.skipIf(!available)("network namespace blocks egress (metadata IP unreachable)", async () => {
    const res = await runInWslSandbox({
      files: [
        {
          path: "entrypoint/main.js",
          content: `
            fetch("http://169.254.169.254/latest/meta-data/", { signal: AbortSignal.timeout(3000) })
              .then(() => console.log("NET-REACHED"))
              .catch(() => console.log("NET-BLOCKED"));
          `,
        },
      ],
      entrypointPath: "entrypoint/main.js",
      task: "net check",
      wallSeconds: 15,
    });
    expect(res.stdout).toContain("NET-BLOCKED");
    expect(res.stdout).not.toContain("NET-REACHED");
  });

  it.skipIf(!available)("host filesystem is hidden (mount namespace hides /mnt/c)", async () => {
    const res = await runInWslSandbox({
      files: [
        {
          path: "entrypoint/main.js",
          content: `
            try { require("fs").readdirSync("/mnt/c/Users"); console.log("HOST-VISIBLE"); }
            catch { console.log("HOST-BLOCKED"); }
          `,
        },
      ],
      entrypointPath: "entrypoint/main.js",
      task: "host check",
      wallSeconds: 15,
    });
    expect(res.stdout).toContain("HOST-BLOCKED");
    expect(res.stdout).not.toContain("HOST-VISIBLE");
  });

  it.skipIf(!available)("wall-time bound kills runaway code", async () => {
    const started = Date.now();
    const res = await runInWslSandbox({
      files: [
        {
          path: "entrypoint/main.js",
          content: `setTimeout(() => console.log("late"), 60000)`,
        },
      ],
      entrypointPath: "entrypoint/main.js",
      task: "sleep",
      wallSeconds: 2,
    });
    expect(res.status).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it.skipIf(!available)("a non-zero exit is failed even when a final frame was printed", async () => {
    const res = await runInWslSandbox({
      files: [{
        path: "entrypoint/main.js",
        content: `console.log(JSON.stringify({ type: "final", text: "partial" })); process.exit(1);`,
      }],
      entrypointPath: "entrypoint/main.js",
      task: "exit check",
      wallSeconds: 15,
    });
    expect(res.status).toBe("failed");
  });

  it.skipIf(!available)("caps output by UTF-8 bytes and flags truncation", async () => {
    const res = await runInWslSandbox({
      files: [{
        path: "entrypoint/main.js",
        content: `process.stdout.write("é".repeat(200000));`,
      }],
      entrypointPath: "entrypoint/main.js",
      task: "cap check",
      wallSeconds: 20,
    });
    expect(Buffer.byteLength(res.stdout, "utf8")).toBeLessThanOrEqual(256 * 1024);
    expect(res.truncated).toBe(true);
  });
});
