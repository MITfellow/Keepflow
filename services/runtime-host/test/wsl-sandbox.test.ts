/**
 * WslSandboxRunner adapter (M3): fail-closed tests always run; real WSL2
 * execution is probe-gated exactly like apps/api sandbox.test.ts
 * (probe at collection time; skipIf when WSL2 is unavailable).
 */
import { describe, expect, it, vi } from "vitest";

import {
  SandboxUnavailableError,
  WslSandboxRunner,
  type SandboxRunRequest,
} from "../src/index.js";

// WSL2 process startup legitimately exceeds 5s (mirrors apps/api).
vi.setConfig({ testTimeout: 30_000 });

function probeRequest(): SandboxRunRequest {
  return {
    tenant: { tenantKind: "workspace", tenantId: "ws-1" },
    runId: "probe-run",
    attempt: 1,
    agentId: "probe.agent",
    agentVersion: "1.0.0",
    entrypointPath: "entrypoint/main.js",
    files: [{ path: "entrypoint/main.js", content: "console.log('probe-ok')" }],
    input: { task: "probe" },
    wallSeconds: 10,
  };
}

async function probeAvailable(): Promise<boolean> {
  try {
    const probe = await new WslSandboxRunner().run(probeRequest());
    return probe.outputText.includes("probe-ok");
  } catch (e) {
    if (e instanceof SandboxUnavailableError) return false;
    throw e;
  }
}

const available = await probeAvailable();

describe("WslSandboxRunner fail-closed behaviour", () => {
  it("throws SandboxUnavailableError when the platform module cannot be loaded", async () => {
    const runner = new WslSandboxRunner({
      importCandidates: ["../../../apps/api/src/runtime/does-not-exist.js"],
    });
    await expect(runner.run(probeRequest())).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  it("rejects an unsafe entrypoint instead of executing it", async () => {
    const runner = new WslSandboxRunner();
    await expect(
      runner.run({ ...probeRequest(), entrypointPath: "entrypoint/main.js; touch /tmp/pwned" }),
    ).rejects.toBeInstanceOf(SandboxUnavailableError);
  });
});

describe("WslSandboxRunner real execution", () => {
  it.skipIf(!available)("runs entrypoint code in WSL2 and returns its output", async () => {
    const runner = new WslSandboxRunner();
    const result = await runner.run({
      tenant: { tenantKind: "workspace", tenantId: "ws-1" },
      runId: "wsl-run-1",
      attempt: 1,
      agentId: "probe.agent",
      agentVersion: "1.0.0",
      entrypointPath: "entrypoint/main.js",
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
      input: { task: "summarize the inbox" },
      wallSeconds: 15,
    });
    expect(result.status).toBe("completed");
    expect(result.outputText).toBe("done:summarize the inbox");
  });
});
