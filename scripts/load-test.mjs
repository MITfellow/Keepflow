/**
 * Load/soak probe (M13): sustained mixed reads against a running API.
 * Usage: node scripts/load-test.mjs [baseUrl] [seconds] [concurrency]
 * Prints one JSON summary line (fzx latency stats + error rate).
 * A full 4h soak uses the same script with a long duration on staging;
 * this repo records the short-run measurements in docs/evidence/.
 */
const base = (process.argv[2] ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const seconds = Number(process.argv[3] ?? 20);
const concurrency = Number(process.argv[4] ?? 10);

const PATHS = ["/healthz", "/readyz", "/v1/agents?limit=12", "/v1/search?q=calendar", "/v1/categories"];
const latencies = [];
let errors = 0;
let count = 0;
const deadline = Date.now() + seconds * 1000;

async function worker(id) {
  let i = id;
  while (Date.now() < deadline) {
    const path = PATHS[i % PATHS.length];
    i += concurrency;
    const started = performance.now();
    try {
      const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(5000) });
      await res.text();
      if (!res.ok) errors += 1;
    } catch {
      errors += 1;
    }
    latencies.push(performance.now() - started);
    count += 1;
  }
}

await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i)));
latencies.sort((a, b) => a - b);
const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] ?? 0;

console.log(
  JSON.stringify({
    base,
    seconds,
    concurrency,
    requests: count,
    errors,
    errorRate: count ? errors / count : 0,
    meanMs: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0,
    p50Ms: pct(50),
    p95Ms: pct(95),
    p99Ms: pct(99),
    rps: count / seconds,
  }),
);
