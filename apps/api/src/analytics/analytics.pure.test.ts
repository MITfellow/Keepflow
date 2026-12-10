import { describe, expect, it } from "vitest";
import {
  computeRollupsFromRows,
  assertMetricEquality,
  toPublishedAnalytics,
  type RollupRunRow,
} from "./service.js";

/** Pure D10 rollup math (no DB): bp success rate, k>=10 suppression, empty window. */

const windowEnd = new Date("2026-12-10T12:00:00.000Z");
const windowStart = new Date(windowEnd.getTime() - 24 * 3_600_000);

function runAt(workspaceId: string, status: string, costMinor = 100, hoursAgo = 1): RollupRunRow {
  return {
    workspaceId,
    status,
    costMinor,
    createdAt: new Date(windowEnd.getTime() - hoursAgo * 3_600_000),
    input: { agentSlug: "demo-agent" },
  };
}

describe("computeRollupsFromRows", () => {
  it("success rate in basis points: 3 completed / 1 failed = 7500bp, sample = terminal", () => {
    const runs: RollupRunRow[] = [
      runAt("w1", "completed"),
      runAt("w2", "completed"),
      runAt("w3", "completed"),
      runAt("w4", "failed"),
      runAt("w5", "running"),
    ];
    const out = computeRollupsFromRows({
      agentSlug: "demo-agent",
      runs,
      installations: [{ createdAt: windowStart }],
      evalResults: [],
      windowStart,
      windowEnd,
    });
    expect(out.metrics.successRate).toEqual({ value: 7500, sampleSize: 4 });
    expect(out.metrics.runsTotal).toEqual({ value: 5, sampleSize: 5 });
    expect(out.metrics.runsCompleted.value).toBe(3);
    expect(out.metrics.runsFailed.value).toBe(1);
    expect(out.metrics.costMinorTotal.value).toBe(500);
    expect(out.metrics.installations.value).toBe(1);
  });

  it("filters runs by input.agentSlug and by window", () => {
    const other: RollupRunRow = {
      ...runAt("w9", "completed"),
      input: { agentSlug: "other-agent" },
    };
    const stale = runAt("w8", "completed", 100, 48);
    const out = computeRollupsFromRows({
      agentSlug: "demo-agent",
      runs: [runAt("w1", "completed"), other, stale],
      installations: [],
      evalResults: [],
      windowStart,
      windowEnd,
    });
    expect(out.metrics.runsTotal.value).toBe(1);
    expect(out.distinctWorkspaceCount).toBe(1);
  });

  it("suppression: <10 distinct workspaces suppresses; >=10 does not", () => {
    const nine = Array.from({ length: 9 }, (_, i) => runAt(`w${i}`, "completed"));
    const few = computeRollupsFromRows({
      agentSlug: "demo-agent",
      runs: nine,
      installations: [],
      evalResults: [],
      windowStart,
      windowEnd,
    });
    expect(few.distinctWorkspaceCount).toBe(9);
    expect(few.suppressed).toBe(true);
    expect(few.suppressionReason).toBe("Too few workspaces to show");

    // 10 runs but only 9 distinct workspaces (w0 twice) is still suppressed.
    const stillFew = computeRollupsFromRows({
      agentSlug: "demo-agent",
      runs: [...nine, runAt("w0", "failed")],
      installations: [],
      evalResults: [],
      windowStart,
      windowEnd,
    });
    expect(stillFew.suppressed).toBe(true);

    const ten = computeRollupsFromRows({
      agentSlug: "demo-agent",
      runs: [...nine, runAt("w9", "completed")],
      installations: [],
      evalResults: [],
      windowStart,
      windowEnd,
    });
    expect(ten.distinctWorkspaceCount).toBe(10);
    expect(ten.suppressed).toBe(false);
    expect(ten.suppressionReason).toBeNull();
  });

  it("empty window: zero raw counts, suppressed (never published as 0)", () => {
    const out = computeRollupsFromRows({
      agentSlug: "demo-agent",
      runs: [],
      installations: [],
      evalResults: [],
      windowStart,
      windowEnd,
    });
    expect(out.metrics.runsTotal).toEqual({ value: 0, sampleSize: 0 });
    expect(out.metrics.successRate).toEqual({ value: 0, sampleSize: 0 });
    expect(out.metrics.evalScore).toEqual({ value: 0, sampleSize: 0 });
    expect(out.distinctWorkspaceCount).toBe(0);
    expect(out.suppressed).toBe(true);

    const published = toPublishedAnalytics({
      agentSlug: "demo-agent",
      windowHours: 24,
      computedAt: windowEnd,
      metrics: out.metrics,
      suppressed: out.suppressed,
    });
    expect(published.suppressed).toBe(true);
    expect(published.suppressionReason).toBe("Too few workspaces to show");
    for (const m of Object.values(published.metrics)) expect(m.value).toBeNull();
  });

  it("eval score: latest per suite for the published version, mean bp, summed sample", () => {
    const out = computeRollupsFromRows({
      agentSlug: "demo-agent",
      runs: Array.from({ length: 10 }, (_, i) => runAt(`w${i}`, "completed")),
      installations: [],
      evalResults: [
        { suiteName: "core", score: 5000, sampleSize: 10, version: "1.0.0", createdAt: new Date("2026-12-01T00:00:00Z") },
        { suiteName: "core", score: 8000, sampleSize: 20, version: "1.0.0", createdAt: new Date("2026-12-09T00:00:00Z") },
        { suiteName: "safety", score: 10000, sampleSize: 5, version: "1.0.0", createdAt: new Date("2026-12-09T00:00:00Z") },
        { suiteName: "core", score: 10000, sampleSize: 99, version: "0.9.0", createdAt: new Date("2026-12-10T00:00:00Z") },
      ],
      publishedVersion: "1.0.0",
      windowStart,
      windowEnd,
    });
    // Latest per suite for 1.0.0: core=8000 (sample 20), safety=10000 (sample 5) → mean 9000, sample 25.
    expect(out.metrics.evalScore).toEqual({ value: 9000, sampleSize: 25 });
    expect(out.suppressed).toBe(false);
  });

  it("published payload: suppressed values null with sample sizes kept; unsuppressed pass through", () => {
    const raw = computeRollupsFromRows({
      agentSlug: "demo-agent",
      runs: [runAt("w1", "completed")],
      installations: [],
      evalResults: [],
      windowStart,
      windowEnd,
    });
    const sup = toPublishedAnalytics({
      agentSlug: "demo-agent",
      windowHours: 24,
      computedAt: windowEnd,
      metrics: raw.metrics,
      suppressed: raw.suppressed,
    });
    expect(sup.metrics.runsTotal.value).toBeNull();
    expect(sup.metrics.runsTotal.sampleSize).toBe(1);

    const unsup = toPublishedAnalytics({
      agentSlug: "demo-agent",
      windowHours: 24,
      computedAt: windowEnd,
      metrics: raw.metrics,
      suppressed: false,
    });
    expect(unsup.metrics.runsTotal.value).toBe(1);
    expect(unsup.suppressed).toBe(false);
    expect(unsup.suppression.reason).toBeNull();
  });

  it("assertMetricEquality: equal published fields pass (timestamps ignored), differing values throw", () => {
    const rawMetrics = computeRollupsFromRows({
      runs: Array.from({ length: 10 }, (_, i) => runAt(`w${i}`, "completed")),
      installations: [],
      evalResults: [],
      windowStart,
      windowEnd,
    }).metrics;
    const base = toPublishedAnalytics({
      agentSlug: "demo-agent",
      windowHours: 24,
      computedAt: windowEnd,
      metrics: rawMetrics,
      suppressed: false,
    });
    const later = toPublishedAnalytics({
      agentSlug: "demo-agent",
      windowHours: 24,
      computedAt: new Date(windowEnd.getTime() + 60_000),
      metrics: rawMetrics,
      suppressed: false,
    });
    expect(assertMetricEquality(base, later)).toBe(true);
    expect(() =>
      assertMetricEquality(base, {
        ...later,
        metrics: { ...later.metrics, runsTotal: { value: 999, sampleSize: 999 } },
      }),
    ).toThrow(/Metric equality failed/);
  });
});
