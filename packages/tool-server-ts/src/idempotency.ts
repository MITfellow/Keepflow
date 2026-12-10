/**
 * Idempotency store port + in-memory implementation.
 *
 * The server scopes every key by (tool_name, key) before it reaches the
 * store, so two tools sharing a caller key never collide. A stored result
 * is replayed verbatim for a repeated (tool, key) on idempotent tiers.
 * Keys are caller/Gateway responsibilities: reusing a key with DIFFERENT
 * arguments replays the first result (the key names the operation).
 */
export interface StoredToolResult {
  result: unknown;
  costMinor?: number;
}

export interface IdempotencyStore {
  get(key: string): Promise<StoredToolResult | undefined> | StoredToolResult | undefined;
  set(key: string, result: StoredToolResult): Promise<void> | void;
}

export interface InMemoryIdempotencyStoreOptions {
  /** Ms a stored result lives. Default 300000 (5 min). 0 = expires immediately. */
  ttlMs?: number;
  /** Max entries; oldest (least recently used) evicted first. Default 1000. */
  maxEntries?: number;
  /** Clock override (tests). Default Date.now. */
  now?: () => number;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, { value: StoredToolResult; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(opts: InMemoryIdempotencyStoreOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 300_000;
    this.maxEntries = opts.maxEntries ?? 1000;
    this.now = opts.now ?? Date.now;
    if (!Number.isFinite(this.ttlMs) || this.ttlMs < 0) {
      throw new TypeError(`InMemoryIdempotencyStore: ttlMs must be finite and >= 0, got ${String(this.ttlMs)}`);
    }
    if (!Number.isInteger(this.maxEntries) || this.maxEntries < 1) {
      throw new TypeError(`InMemoryIdempotencyStore: maxEntries must be a positive integer, got ${String(this.maxEntries)}`);
    }
  }

  get size(): number {
    this.prune(this.now());
    return this.entries.size;
  }

  get(key: string): StoredToolResult | undefined {
    const hit = this.entries.get(key);
    if (hit === undefined) return undefined;
    if (hit.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // LRU touch: reinsert as most-recently-used.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }

  set(key: string, result: StoredToolResult): void {
    const now = this.now();
    this.prune(now);
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { value: result, expiresAt: now + this.ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(now: number): void {
    for (const [key, hit] of this.entries) {
      if (hit.expiresAt <= now) this.entries.delete(key);
    }
  }
}
