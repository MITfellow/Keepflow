/**
 * JSONL-persisted HistoryStore for the local emulator (M6 CLI).
 *
 * Wraps the runtime-host HistoryStore port (in practice the in-memory
 * store) and appends every stored event as one JSON line to
 * `<runsDir>/<sanitized runId>.jsonl`, so emulator history survives a
 * restart and can be reloaded, inspected, and replayed offline. Lines:
 *   {tenantKind, tenantId, runId, event}     — a stored history event
 *   {tenantKind, tenantId, runId, segment}   — a segment record
 *   {tenantKind, tenantId, runId, meta}      — emulator run metadata
 *   {tenantKind, tenantId, runId, wire}      — captured wire message
 * Reloading replays `event` lines into the wrapped store in order; wire
 * and meta lines are surfaced separately and never enter history.
 *
 * Honesty: this is a dev-only local file store. It is not the platform
 * PostgreSQL history, not multi-process safe, and memory/artifact stores
 * beside it are in-memory only (see emulator docs).
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type {
  HistoryAppendOptions,
  HistoryAppendResult,
  HistoryEventDraft,
  HistoryReadResult,
  HistoryStore,
  RunKey,
  SegmentCloseInput,
  SegmentCloseResult,
  SegmentRecord,
  StoredHistoryEvent,
  TenantRef,
} from "./host-types.js";

export interface RunMetaLine {
  runId: string;
  agentId?: string;
  agentVersion?: string;
  entry?: string;
  startedAt?: string;
  source?: string;
}

export interface ParsedRunFile {
  events: StoredHistoryEvent[];
  segments: SegmentRecord[];
  metas: RunMetaLine[];
  wires: Array<Record<string, unknown>>;
  corruptLines: number;
}

export function sanitizeRunId(runId: string): string {
  const cleaned = runId.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned === "" || cleaned === "." || cleaned === ".." ? "run" : cleaned;
}

function eventLine(key: RunKey, event: StoredHistoryEvent): Record<string, unknown> {
  return { tenantKind: key.tenantKind, tenantId: key.tenantId, runId: key.runId, event };
}

export class JsonlHistoryStore implements HistoryStore {
  private readonly inner: HistoryStore;
  readonly runsDir: string;
  /** Wire messages recovered from disk, keyed by runId (never in history). */
  readonly loadedWire = new Map<string, Array<Record<string, unknown>>>();
  /** Run metadata recovered from disk, keyed by runId. */
  readonly loadedMeta = new Map<string, RunMetaLine>();

  constructor(inner: HistoryStore, runsDir: string) {
    this.inner = inner;
    this.runsDir = runsDir;
  }

  fileFor(key: RunKey): string {
    return path.join(this.runsDir, `${sanitizeRunId(key.runId)}.jsonl`);
  }

  listRunFiles(): string[] {
    if (!existsSync(this.runsDir)) return [];
    return readdirSync(this.runsDir)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .map((name) => path.join(this.runsDir, name));
  }

  private appendLine(file: string, line: Record<string, unknown>): void {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(line)}\n`, "utf8");
  }

  /** Persist emulator metadata (start-of-run identity; no run input). */
  appendMeta(key: RunKey, meta: RunMetaLine): void {
    this.appendLine(this.fileFor(key), {
      tenantKind: key.tenantKind,
      tenantId: key.tenantId,
      runId: key.runId,
      meta,
    });
  }

  /** Persist a captured wire message for console UI preview (redacted by caller). */
  appendWire(key: RunKey, wire: Record<string, unknown>): void {
    this.appendLine(this.fileFor(key), {
      tenantKind: key.tenantKind,
      tenantId: key.tenantId,
      runId: key.runId,
      wire,
    });
  }

  private async persistDelta(key: RunKey, afterSeq: number): Promise<void> {
    const page = await this.inner.read(key, afterSeq, Number.MAX_SAFE_INTEGER);
    if (page.events.length === 0) return;
    const file = this.fileFor(key);
    mkdirSync(path.dirname(file), { recursive: true });
    const lines = page.events.map((event) => JSON.stringify(eventLine(key, event)));
    appendFileSync(file, `${lines.join("\n")}\n`, "utf8");
  }

  async append(
    runKey: RunKey,
    events: HistoryEventDraft[],
    opts: HistoryAppendOptions = {},
  ): Promise<HistoryAppendResult> {
    const prevLast = await this.inner.lastSeq(runKey);
    const result = await this.inner.append(runKey, events, opts);
    await this.persistDelta(runKey, prevLast);
    return result;
  }

  async read(runKey: RunKey, afterSeq: number, limit: number): Promise<HistoryReadResult> {
    return this.inner.read(runKey, afterSeq, limit);
  }

  async lastSeq(runKey: RunKey): Promise<number> {
    return this.inner.lastSeq(runKey);
  }

  async byteTotal(runKey: RunKey): Promise<number> {
    return this.inner.byteTotal(runKey);
  }

  async createSegment(
    runKey: RunKey,
    input: { chainId: string; segmentSeq: number; predecessorRunId: string | null; createdAt?: string },
  ): Promise<SegmentRecord> {
    const record = await this.inner.createSegment(runKey, input);
    this.appendLine(this.fileFor(runKey), {
      tenantKind: runKey.tenantKind,
      tenantId: runKey.tenantId,
      runId: runKey.runId,
      segment: record,
    });
    return record;
  }

  async listSegments(tenant: TenantRef, chainId: string): Promise<SegmentRecord[]> {
    return this.inner.listSegments(tenant, chainId);
  }

  async readChain(tenant: TenantRef, chainId: string): Promise<StoredHistoryEvent[]> {
    return this.inner.readChain(tenant, chainId);
  }

  async closeSegmentAndCreateSuccessor(
    runKey: RunKey,
    input: SegmentCloseInput,
  ): Promise<SegmentCloseResult> {
    const prevLast = await this.inner.lastSeq(runKey);
    const succPrev = await this.inner.lastSeq(input.successorRunKey);
    const result = await this.inner.closeSegmentAndCreateSuccessor!(runKey, input);
    await this.persistDelta(runKey, prevLast);
    await this.persistDelta(input.successorRunKey, succPrev);
    this.appendLine(this.fileFor(input.successorRunKey), {
      tenantKind: input.successorRunKey.tenantKind,
      tenantId: input.successorRunKey.tenantId,
      runId: input.successorRunKey.runId,
      segment: result.segment,
    });
    return result;
  }

  /**
   * Reload every run file into the wrapped store. Returns the run ids
   * found. Idempotent per process: call once at boot before any live run.
   * Corrupt lines are counted and skipped, never silently swallowed into
   * a "clean" claim — the count is returned to the caller.
   */
  async loadExisting(): Promise<{ runIds: string[]; corruptLines: number }> {
    const runIds: string[] = [];
    let corruptLines = 0;
    for (const file of this.listRunFiles()) {
      const parsed = parseRunFileText(readFileSync(file, "utf8"));
      corruptLines += parsed.corruptLines;
      const runId = parsed.events[0]?.chain_id ?? path.basename(file, ".jsonl");
      // Group events by their recorded run key (file order preserved).
      const byKey = new Map<string, { key: RunKey; events: StoredHistoryEvent[] }>();
      for (const event of parsed.events) {
        // The tenant/run identity for wrapped-store replay comes from the
        // file line itself; parseRunFileText normalises bare events with
        // the filename-derived key attached below via `__runKey`.
        const raw = event as StoredHistoryEvent & { __runKey?: RunKey };
        const key: RunKey = raw.__runKey ?? {
          tenantKind: "local",
          tenantId: "local-emulator",
          runId,
        };
        const groupKey = `${key.tenantKind}\u0000${key.tenantId}\u0000${key.runId}`;
        const group = byKey.get(groupKey) ?? { key, events: [] };
        group.events.push(event);
        byKey.set(groupKey, group);
      }
      for (const { key, events } of byKey.values()) {
        let expected = await this.inner.lastSeq(key);
        for (const event of events) {
          if (event.event_id <= expected) continue;
          const draft: HistoryEventDraft = {
            kind: event.kind,
            step_path: event.step_path,
            ...(event.payload !== undefined ? { payload: event.payload } : {}),
            ...(event.command_fingerprint !== undefined
              ? { command_fingerprint: event.command_fingerprint }
              : {}),
              labels: [...event.labels],
            recorded_at: event.recorded_at,
          };
          const result = await this.inner.append(
            key,
            [draft],
            {
              expectedLastSeq: expected,
              chainId: event.chain_id,
              segmentSeq: event.segment_seq,
              nowIso: event.recorded_at,
            },
          );
          expected = result.lastSeq;
        }
        if (!runIds.includes(key.runId)) runIds.push(key.runId);
      }
      for (const segment of parsed.segments) {
        try {
          await this.inner.createSegment(
            { tenantKind: segment.tenantKind, tenantId: segment.tenantId, runId: segment.runId },
            {
              chainId: segment.chainId,
              segmentSeq: segment.segmentSeq,
              predecessorRunId: segment.predecessorRunId,
              createdAt: segment.createdAt,
            },
          );
        } catch {
          // Segment already registered by event replay ordering; the
          // record itself remains visible via listSegments either way.
        }
      }
      for (const meta of parsed.metas) this.loadedMeta.set(meta.runId, meta);
      const wireRunId = parsed.metas[0]?.runId ?? runId;
      if (parsed.wires.length > 0) {
        this.loadedWire.set(wireRunId, [...(this.loadedWire.get(wireRunId) ?? []), ...parsed.wires]);
      }
      if (parsed.events.length === 0 && parsed.metas.length === 0 && !runIds.includes(runId)) {
        runIds.push(runId);
      }
    }
    return { runIds, corruptLines };
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Parse one run JSONL file's text into events/segments/metas/wires. */
export function parseRunFileText(text: string): ParsedRunFile {
  const out: ParsedRunFile = { events: [], segments: [], metas: [], wires: [], corruptLines: 0 };
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      out.corruptLines += 1;
      continue;
    }
    const rec = asRecord(parsed);
    if (rec === null) {
      out.corruptLines += 1;
      continue;
    }
    if (asRecord(rec["event"]) !== null) {
      const event = rec["event"] as StoredHistoryEvent;
      const key: RunKey = {
        tenantKind: typeof rec["tenantKind"] === "string" ? (rec["tenantKind"] as RunKey["tenantKind"]) : "local",
        tenantId: typeof rec["tenantId"] === "string" ? rec["tenantId"] : "local-emulator",
        runId: typeof rec["runId"] === "string" ? rec["runId"] : event.chain_id,
      };
      out.events.push({ ...event, __runKey: key } as StoredHistoryEvent);
      continue;
    }
    if (asRecord(rec["segment"]) !== null) {
      out.segments.push(rec["segment"] as SegmentRecord);
      continue;
    }
    if (asRecord(rec["meta"]) !== null) {
      out.metas.push(rec["meta"] as RunMetaLine);
      continue;
    }
    if (asRecord(rec["wire"]) !== null) {
      out.wires.push(rec["wire"] as Record<string, unknown>);
      continue;
    }
    if (typeof rec["kind"] === "string" && typeof rec["event_id"] === "number") {
      out.events.push(parsed as StoredHistoryEvent);
      continue;
    }
    out.corruptLines += 1;
  }
  return out;
}

/** Minimal bundle event shape (what inspect/replay consume). */
export interface BundleEvent {
  event_id: number;
  kind: string;
  step_path: string;
  payload?: unknown;
  labels?: string[];
  recorded_at?: string;
  [key: string]: unknown;
}

/**
 * Load a run bundle: NDJSON lines, a bare event array, or
 * `{runId?, events:[...]}`. Golden scenarios ({steps}) are rejected with
 * guidance toward `replay-test`.
 */
export function parseBundleText(text: string, sourceName: string): { runId?: string; events: BundleEvent[] } {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && !trimmed.includes("\n{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      parsed = null;
    }
    const rec = asRecord(parsed);
    if (rec !== null) {
      if (Array.isArray(rec["steps"])) {
        throw new Error(
          `${sourceName} is a golden scenario ({steps}), not a run bundle — use \`agentstore agent replay-test\` for goldens`,
        );
      }
      if (Array.isArray(rec["events"])) {
        return {
          ...(typeof rec["runId"] === "string" ? { runId: rec["runId"] } : {}),
          events: rec["events"] as BundleEvent[],
        };
      }
      if (typeof rec["kind"] === "string") return { events: [parsed as BundleEvent] };
    }
  }
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) return { events: parsed as BundleEvent[] };
  }
  const parsed = parseRunFileText(text);
  if (parsed.corruptLines > 0 && parsed.events.length === 0) {
    throw new Error(`${sourceName}: no recognisable bundle events (corrupt lines: ${parsed.corruptLines})`);
  }
  const events = parsed.events.map((event) => {
    const { __runKey: _dropped, ...rest } = event as StoredHistoryEvent & { __runKey?: unknown };
    void _dropped;
    return rest as BundleEvent;
  });
  return { events };
}

const SECRET_KEY = /secret|api_?key|access_?token|auth_?token|password|passwd|authorization|credential|private_?key/i;

/** Deep-redact values whose key looks secret-bearing. Never returns input refs. */
export function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => redactValue(v));
  const rec = asRecord(value);
  if (rec === null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = SECRET_KEY.test(k) ? "[redacted]" : redactValue(v);
  }
  return out;
}

export interface RunSummary {
  totalEvents: number;
  byKind: Record<string, number>;
  steps: Array<{ stepPath: string; kinds: string[]; firstIndex: number; lastIndex: number }>;
  toolCalls: string[];
  costMinor: number;
  derivedState: string;
}

function scanCost(value: unknown, acc: { total: number }): void {
  if (Array.isArray(value)) {
    for (const v of value) scanCost(v, acc);
    return;
  }
  const rec = asRecord(value);
  if (rec === null) return;
  for (const [k, v] of Object.entries(rec)) {
    if (
      (k === "costMinor" || k === "cost_minor" || k === "amount_minor" || k === "spent_minor") &&
      typeof v === "number" &&
      Number.isFinite(v)
    ) {
      acc.total += v;
    } else {
      scanCost(v, acc);
    }
  }
}

/** Derive a display state from recorded events (recorded runs only). */
export function deriveState(events: readonly BundleEvent[]): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const kind = events[i]?.kind ?? "";
    if (kind === "run.completed") return "completed";
    if (kind === "run.failed") return "failed";
    if (kind === "run.continue_as_new.completed") return "continued_as_new";
    if (kind === "approval.request.completed") return "waiting_input (approval pending in recording)";
    if (kind === "signal.wait.completed" || kind === "timer.start.completed") return "parked (wait recorded)";
  }
  return events.length === 0 ? "empty" : "recorded (non-terminal)";
}

/** Summarise a bundle's events: kinds, step paths, tool calls, cost. */
export function summarizeEvents(events: readonly BundleEvent[]): RunSummary {
  const byKind: Record<string, number> = {};
  const stepMap = new Map<string, { stepPath: string; kinds: string[]; firstIndex: number; lastIndex: number }>();
  const toolCalls: string[] = [];
  const cost = { total: 0 };
  events.forEach((event, index) => {
    byKind[event.kind] = (byKind[event.kind] ?? 0) + 1;
    scanCost(event.payload, cost);
    const payload = asRecord(event.payload);
    if (event.kind === "tool.call.completed" && typeof payload?.["tool_id"] === "string") {
      toolCalls.push(payload["tool_id"]);
    }
    const stepPath = typeof event.step_path === "string" ? event.step_path : "";
    const step = stepMap.get(stepPath) ?? { stepPath, kinds: [], firstIndex: index, lastIndex: index };
    if (!step.kinds.includes(event.kind)) step.kinds.push(event.kind);
    step.lastIndex = index;
    stepMap.set(stepPath, step);
  });
  return {
    totalEvents: events.length,
    byKind,
    steps: [...stepMap.values()].sort((a, b) => a.firstIndex - b.firstIndex),
    toolCalls,
    costMinor: cost.total,
    derivedState: deriveState(events),
  };
}
