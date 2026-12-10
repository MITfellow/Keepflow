/**
 * D13 short-run load probe: mixed read paths against a running API.
 * Usage:
 *   node scripts/load-probe.mjs --base http://127.0.0.1:8080 --seconds 25 --concurrency 8 [--out docs/evidence/d13-load.json]
 *
 * Mix (by request share): GET /healthz 20%, GET /v1/meta 20%,
 * GET /v1/agents?limit=5 30%, GET /v1/categories 15%,
 * GET /v1/agents/nonexistent-slug 15% (404 expected; counts as a
 * completed response, not an error). Errors = network failures/timeouts
 * or 5xx statuses. Percentiles are nearest-rank over all attempt latencies.
 * Prints one JSON summary to stdout; writes the same JSON to --out if given.
 * Honest scope: a short-run probe on the local dev stack, not a soak test.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const out = { base: "http://127.0.0.1:8080", seconds: 25, concurrency: 8, outPath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--base" || a === "--seconds" || a === "--concurrency" || a === "--out") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) {
        console.error(`missing value for ${a}`);
        process.exit(2);
      }
      i += 1;
      if (a === "--base") out.base = v.replace(/\/$/, "");
      else if (a === "--seconds") out.seconds = Number(v);
      else if (a === "--concurrency") out.concurrency = Number(v);
      else out.outPath = v;
    } else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/load-probe.mjs --base http://127.0.0.1:8080 --seconds 25 --concurrency 8 [--out <path>]",
      );
      process.exit(0);
    } else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  if (!Number.isFinite(out.seconds) || out.seconds <= 0 || !Number.isInteger(out.seconds)) {
    console.error("--seconds must be a positive integer");
    process.exit(2);
  }
  if (!Number.isInteger(out.concurrency) || out.concurrency < 1) {
    console.error("--concurrency must be a positive integer");
    process.exit(2);
  }
  return out;
}

const { base, seconds, concurrency, outPath } = parseArgs(process.argv.slice(2));

const MIX = [
  ...Array(20).fill("/healthz"),
  ...Array(20).fill("/v1/meta"),
  ...Array(30).fill("/v1/agents?limit=5"),
  ...Array(15).fill("/v1/categories"),
  ...Array(15).fill("/v1/agents/nonexistent-slug"),
];

const latencies = [];
const statusCounts = {};
let total = 0;
let errors = 0;
let networkErrors = 0;
let serverErrors = 0;

const startedAtMs = performance.now();
const deadline = Date.now() + seconds * 1000;

async function worker(id) {
  let i = id;
  while (Date.now() < deadline) {
    const p = MIX[i % MIX.length];
    i += concurrency;
    const started = performance.now();
    try {
      const res = await fetch(`${base}${p}`, { signal: AbortSignal.timeout(5000) });
      await res.text();
      const key = String(res.status);
      statusCounts[key] = (statusCounts[key] ?? 0) + 1;
      if (res.status >= 500) {
        errors += 1;
        serverErrors += 1;
      }
    } catch {
      networkErrors += 1;
      errors += 1;
      statusCounts.network_error = (statusCounts.network_error ?? 0) + 1;
    }
    latencies.push(performance.now() - started);
    total += 1;
  }
}

await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));

const durationSec = (performance.now() - startedAtMs) / 1000;
latencies.sort((a, b) => a - b);
const nearestRank = (pct) => {
  if (latencies.length === 0) return 0;
  const rank = Math.ceil((pct / 100) * latencies.length);
  return latencies[Math.min(latencies.length - 1, Math.max(0, rank - 1))] ?? 0;
};
const round3 = (n) => Math.round(n * 1000) / 1000;

const summary = {
  label: `short-run probe (${seconds}s), local dev stack, not a soak`,
  base,
  seconds,
  concurrency,
  total,
  requests: total,
  errors,
  networkErrors,
  serverErrors,
  errorRate: total ? round3(errors / total) : 0,
  statusCounts,
  meanMs: latencies.length ? round3(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0,
  p50Ms: round3(nearestRank(50)),
  p95Ms: round3(nearestRank(95)),
  p99Ms: round3(nearestRank(99)),
  maxMs: latencies.length ? round3(latencies[latencies.length - 1]) : 0,
  durationSec: round3(durationSec),
  rps: durationSec > 0 ? round3(total / durationSec) : 0,
  at: new Date().toISOString(),
};

const json = JSON.stringify(summary, null, 2);
console.log(json);

if (outPath) {
  const dir = path.dirname(outPath);
  if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
  writeFileSync(outPath, `${json}\n`, "utf8");
}
