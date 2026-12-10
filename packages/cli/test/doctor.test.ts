/** Doctor probe logic with an injected probe (no real spawns). */
import { describe, expect, it } from "vitest";

import { formatDoctorReport, runDoctor, type ProbeFn } from "../src/doctor.js";

function probeFrom(map: Record<string, { code: number; stdout: string }>): ProbeFn {
  return async (cmd, args) => {
    const key = `${cmd} ${args.join(" ")}`.trim();
    const hit = map[key] ?? map[cmd];
    if (hit !== undefined) return { code: hit.code, stdout: hit.stdout, stderr: "" };
    return { code: 127, stdout: "", stderr: "not found" };
  };
}

describe("runDoctor (injected probes)", () => {
  it("passes when node >= 22 and reports python/go/db rows honestly", async () => {
    const probe = probeFrom({
      "python3.11 --version": { code: 0, stdout: "Python 3.11.9\n" },
      go: { code: 0, stdout: "go version go1.22.0 linux/amd64\n" },
    });
    const report = await runDoctor({ probe, env: {}, cwd: process.cwd(), nodeVersion: "v22.11.0" });
    expect(report.ok).toBe(true);
    const byName = new Map(report.rows.map((r) => [r.name, r]));
    expect(byName.get("node")?.status).toBe("ok");
    expect(byName.get("node")?.required).toBe(true);
    expect(byName.get("python3.11")?.status).toBe("ok");
    expect(byName.get("go")?.status).toBe("ok");
    expect(byName.get("database-url")?.status).toBe("skipped");
    expect(byName.get("arp-spec-goldens")?.status).toBe("ok");
    expect(byName.get("model-provider")?.detail).toContain("dev-fake");
    expect(formatDoctorReport(report)).toContain("doctor: required checks pass");
  });

  it("fails (exit criteria) when node is too old, even if everything else passes", async () => {
    const probe = probeFrom({
      "python3.11 --version": { code: 0, stdout: "Python 3.11.9\n" },
      go: { code: 0, stdout: "go version go1.22.0\n" },
    });
    const report = await runDoctor({ probe, env: {}, cwd: process.cwd(), nodeVersion: "v20.10.0" });
    expect(report.ok).toBe(false);
    expect(report.rows.find((r) => r.name === "node")?.status).toBe("error");
    expect(formatDoctorReport(report)).toContain("REQUIRED CHECKS FAILED");
  });

  it("warns when only a non-3.11 python exists and go is missing", async () => {
    const probe = probeFrom({
      python3: { code: 0, stdout: "Python 3.12.1\n" },
    });
    const report = await runDoctor({ probe, env: {}, cwd: process.cwd(), nodeVersion: "v22.0.0" });
    const byName = new Map(report.rows.map((r) => [r.name, r]));
    expect(byName.get("python3.11")?.status).toBe("warn");
    expect(byName.get("go")?.status).toBe("missing");
    expect(report.ok).toBe(true); // only node is required
  });
});
