/**
 * MemoryStore + ArtifactStore implementations (SDK M4).
 *
 * Two implementations of each port with identical semantics:
 *  - InMemory*: process-local, for tests/skeleton and as the coordinator's
 *    non-durable default (mirrors InMemoryTimerStore's posture).
 *  - Pg*: PostgreSQL against migration 0002_arp_memory_artifacts.sql
 *    (`arp_memory_entries`, `arp_artifacts`), lax-RLS GUCs per transaction
 *    exactly as PgHistoryStore/PgTimerStore.
 *
 * Scope safety: ports take a host-derived MemoryScopeRef. The coordinator
 * derives namespace+scope_key from the authenticated run_context and never
 * forwards agent-supplied scope fields (03 §6.4.5 tenancy binding). Tenant
 * is carried on every row and in every query (service-layer boundary);
 * RLS is defence in depth.
 *
 * Query determinism (S-056): list/query always order by key ascending
 * (UTF-16 code-unit order in JS; PG rows are re-sorted in JS so both
 * implementations agree byte-for-byte on order). Vector ranking is M5;
 * M4 returns the key-ordered snapshot the coordinator records in history.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import { canonicalBytes } from "@agentstore/arp-spec/canonical";

import { resolvePgPool, type PgStoreOptions } from "./history-pg.js";
import {
  HostError,
  MEMORY_NAMESPACES,
  VALID_LABELS,
  deepClone,
  makeErrorBody,
  type ArtifactChunkInput,
  type ArtifactGetOptions,
  type ArtifactGetResult,
  type ArtifactListOptions,
  type ArtifactListResult,
  type ArtifactMeta,
  type ArtifactPutInput,
  type ArtifactPutResult,
  type ArtifactStore,
  type MemoryCasInput,
  type MemoryDeleteOptions,
  type MemoryEntry,
  type MemoryGetResult,
  type MemoryListItem,
  type MemoryListOptions,
  type MemoryListResult,
  type MemoryNamespace,
  type MemoryPredicate,
  type MemoryPutInput,
  type MemoryQueryOptions,
  type MemoryQueryResult,
  type MemoryReadOptions,
  type MemoryScopeRef,
  type MemoryStore,
  type TenantRef,
} from "./ports.js";

// --------------------------------------------------------------------- helpers

function fail(
  code: string,
  message: string,
  opts: { retryable?: boolean; subcode?: string; details?: Record<string, unknown> } = {},
): never {
  throw new HostError(makeErrorBody(code, message, opts));
}

const MAX_KEY_CHARS = 1024;
const MAX_SCOPE_KEY_CHARS = 1024;
const MAX_LABELS = 64;
const MAX_PREDICATE_DEPTH = 32;
const SHA256_RE = /^[a-f0-9]{64}$/;

function resolveNowMs(nowMs: number | undefined): number {
  const now = nowMs ?? Date.now();
  if (!Number.isFinite(now) || now < 0) fail("invalid_argument", "nowMs must be a finite non-negative number");
  return Math.floor(now);
}

function validateScope(scope: MemoryScopeRef): MemoryScopeRef {
  if (!MEMORY_NAMESPACES.includes(scope.namespace)) {
    fail("invalid_argument", `unknown memory namespace: ${String(scope.namespace)}`, { subcode: "invalid_namespace" });
  }
  if (typeof scope.scopeKey !== "string" || scope.scopeKey === "" || scope.scopeKey.length > MAX_SCOPE_KEY_CHARS) {
    fail("invalid_argument", "scope_key must be a non-empty string of at most 1024 characters", { subcode: "invalid_scope" });
  }
  if (scope.scopeKey.includes("\u0000")) fail("invalid_argument", "scope_key must not contain NUL", { subcode: "invalid_scope" });
  if (scope.tenant.tenantId === "" || (scope.tenant.tenantKind as string) === "") {
    fail("invalid_argument", "memory scope requires a tenant", { subcode: "invalid_scope" });
  }
  return scope;
}

function validateKey(key: string): string {
  if (typeof key !== "string" || key === "" || key.length > MAX_KEY_CHARS) {
    fail("invalid_argument", `memory key must be a string of 1..${MAX_KEY_CHARS} characters`, { subcode: "invalid_key" });
  }
  if (key.includes("\u0000")) fail("invalid_argument", "memory key must not contain NUL", { subcode: "invalid_key" });
  return key;
}

function validateLabels(labels: string[] | undefined): string[] {
  if (labels === undefined) return [];
  if (!Array.isArray(labels) || labels.length > MAX_LABELS) {
    fail("invalid_argument", `labels must be an array of at most ${MAX_LABELS} entries`, { subcode: "invalid_labels" });
  }
  const out: string[] = [];
  for (const lab of labels) {
    if (typeof lab !== "string" || !VALID_LABELS.includes(lab)) {
      fail("invalid_argument", `unknown security label: ${String(lab)}`, { subcode: "invalid_labels" });
    }
    if (!out.includes(lab)) out.push(lab);
  }
  return out;
}

function validateMemoryLabels(input: Record<string, string> | undefined): Record<string, string> {
  if (input === undefined) return {};
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    fail("invalid_argument", "memory_labels must be an object of string values", { subcode: "invalid_memory_labels" });
  }
  const entries = Object.entries(input);
  if (entries.length > 32) {
    fail("invalid_argument", "memory_labels allows at most 32 entries", { subcode: "invalid_memory_labels" });
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (k.length === 0 || k.length > 64 || typeof v !== "string" || v.length > 256) {
      fail("invalid_argument", "memory_labels keys <=64 chars, string values <=256 chars", {
        subcode: "invalid_memory_labels",
      });
    }
    out[k] = v;
  }
  return out;
}

function validateVersionString(version: string | undefined, field: string): string {
  if (version === undefined || !/^\d+$/.test(version)) {
    fail("invalid_argument", `${field} must be a decimal version string`, { subcode: "invalid_version" });
  }
  return version;
}

function computeExpiresAt(input: { ttlMs?: number; expiresAtIso?: string }, nowMs: number): string | null {
  if (input.expiresAtIso !== undefined) {
    const parsed = Date.parse(input.expiresAtIso);
    if (!Number.isFinite(parsed)) fail("invalid_argument", "expires_at must be an ISO timestamp", { subcode: "invalid_expiry" });
    return new Date(parsed).toISOString();
  }
  if (input.ttlMs !== undefined) {
    if (!Number.isInteger(input.ttlMs) || input.ttlMs < 0) {
      fail("invalid_argument", "ttl_ms must be a non-negative integer", { subcode: "invalid_ttl" });
    }
    return new Date(nowMs + input.ttlMs).toISOString();
  }
  return null;
}

function assertJsonValue(value: unknown): void {
  try {
    canonicalBytes(value);
  } catch {
    fail("invalid_argument", "memory value must be a JSON value", { subcode: "invalid_value" });
  }
}

function isExpired(entry: Pick<MemoryEntry, "expiresAt">, nowMs: number): boolean {
  return entry.expiresAt !== null && Date.parse(entry.expiresAt) <= nowMs;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return 100;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
    fail("invalid_argument", "limit must be a non-negative integer", { subcode: "invalid_limit" });
  }
  return Math.min(limit, 1000);
}

function validateCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined;
  if (typeof cursor !== "string" || cursor.length > MAX_KEY_CHARS + 256) {
    fail("invalid_argument", "cursor is invalid", { subcode: "invalid_cursor" });
  }
  return cursor;
}

// ------------------------------------------------------------------ predicate

/** Validate a MemoryPredicate tree (pinned language); throws invalid_argument outside it. */
export function validateMemoryPredicate(predicate: MemoryPredicate, depth = 0): void {
  if (depth > MAX_PREDICATE_DEPTH) fail("invalid_argument", "memory predicate is nested too deeply");
  if (typeof predicate !== "object" || predicate === null || Array.isArray(predicate)) {
    fail("invalid_argument", "memory predicate must be an object");
  }
  const op = predicate.op;
  if (op !== "eq" && op !== "prefix" && op !== "contains" && op !== "and" && op !== "or" && op !== "not") {
    fail("invalid_argument", `unknown memory predicate op: ${String(op)}`, { subcode: "invalid_predicate" });
  }
  if (predicate.field !== undefined && (typeof predicate.field !== "string" || predicate.field.length > 256)) {
    fail("invalid_argument", "memory predicate field must be a short string", { subcode: "invalid_predicate" });
  }
  if (op === "and" || op === "or") {
    if (!Array.isArray(predicate.args)) fail("invalid_argument", `${op} predicate requires args array`, { subcode: "invalid_predicate" });
    for (const arg of predicate.args) validateMemoryPredicate(arg, depth + 1);
    return;
  }
  if (op === "not") {
    if (!Array.isArray(predicate.args) || predicate.args.length !== 1) {
      fail("invalid_argument", "not predicate requires exactly one arg", { subcode: "invalid_predicate" });
    }
    validateMemoryPredicate(predicate.args[0] as MemoryPredicate, depth + 1);
    return;
  }
  if (!("value" in predicate)) fail("invalid_argument", `${op} predicate requires value`, { subcode: "invalid_predicate" });
  if ((op === "prefix" || op === "contains") && typeof predicate.value !== "string") {
    fail("invalid_argument", `${op} predicate value must be a string`, { subcode: "invalid_predicate" });
  }
  try {
    canonicalBytes(predicate.value);
  } catch {
    fail("invalid_argument", "memory predicate value must be a JSON value", { subcode: "invalid_predicate" });
  }
}

function navigatePathRoot(value: unknown, path: string): unknown {
  let cur: unknown = value;
  for (const seg of path.split(".")) {
    if (seg === "") return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || String(idx) !== seg) return undefined;
      cur = cur[idx];
    } else if (typeof cur === "object" && cur !== null) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
    if (cur === undefined) return undefined;
  }
  return cur;
}

function resolvePredicateField(entry: MemoryEntry, field: string | undefined): unknown {
  if (field === undefined || field === "" || field === "value") return entry.value;
  if (field === "key") return entry.key;
  if (field === "labels") return entry.labels;
  if (field.startsWith("value.")) return navigatePathRoot(entry.value, field.slice("value.".length));
  if (field.startsWith("label:")) return entry.memoryLabels[field.slice("label:".length)];
  if (field.startsWith("labels.")) return entry.memoryLabels[field.slice("labels.".length)];
  if (field.startsWith("key.")) return undefined;
  // Bare dotted path addresses into the entry value (schema: "value.path named by field").
  return navigatePathRoot(entry.value, field);
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  try {
    return canonicalBytes(a).equals(canonicalBytes(b));
  } catch {
    return false;
  }
}

/** Deterministic predicate evaluation over one entry (eq/prefix/contains/and/or/not). */
export function matchesMemoryPredicate(entry: MemoryEntry, predicate: MemoryPredicate): boolean {
  switch (predicate.op) {
    case "and":
      return (predicate.args ?? []).every((arg) => matchesMemoryPredicate(entry, arg));
    case "or":
      return (predicate.args ?? []).some((arg) => matchesMemoryPredicate(entry, arg));
    case "not":
      return !matchesMemoryPredicate(entry, (predicate.args ?? [])[0] as MemoryPredicate);
    case "eq": {
      const target = resolvePredicateField(entry, predicate.field);
      if (target === undefined) return false;
      if (Array.isArray(target) && !Array.isArray(predicate.value)) {
        return target.some((el) => jsonDeepEqual(el, predicate.value));
      }
      return jsonDeepEqual(target, predicate.value);
    }
    case "prefix": {
      const target = resolvePredicateField(entry, predicate.field);
      const needle = predicate.value as string;
      if (typeof target === "string") return target.startsWith(needle);
      if (Array.isArray(target)) return target.some((el) => typeof el === "string" && el.startsWith(needle));
      return false;
    }
    case "contains": {
      const target = resolvePredicateField(entry, predicate.field);
      const needle = predicate.value as string;
      if (typeof target === "string") return target.includes(needle);
      if (Array.isArray(target)) {
        return target.some((el) => jsonDeepEqual(el, needle) || (typeof el === "string" && el.includes(needle)));
      }
      return false;
    }
  }
}

// -------------------------------------------------------------- shared paging

function pageEntries<T extends { key: string }>(
  sorted: T[],
  opts: { limit?: number; cursor?: string },
): { page: T[]; nextCursor?: string } {
  const limit = normalizeLimit(opts.limit);
  const cursor = validateCursor(opts.cursor);
  const rest = cursor === undefined ? sorted : sorted.filter((e) => compareStrings(e.key, cursor) > 0);
  const page = rest.slice(0, limit);
  const result: { page: T[]; nextCursor?: string } = { page };
  const last = page[page.length - 1];
  if (last !== undefined && rest.length > page.length) result.nextCursor = last.key;
  return result;
}

// ------------------------------------------------------------------ in-memory

function memKey(scope: MemoryScopeRef, key: string): string {
  return [scope.tenant.tenantKind, scope.tenant.tenantId, scope.namespace, scope.scopeKey, key].join("\u0000");
}

export class InMemoryMemoryStore implements MemoryStore {
  private readonly entries = new Map<string, MemoryEntry>();

  private liveLookup(mapKey: string, nowMs: number): { entry: MemoryEntry | null; expired: boolean } {
    const entry = this.entries.get(mapKey);
    if (entry === undefined) return { entry: null, expired: false };
    if (isExpired(entry, nowMs)) {
      this.entries.delete(mapKey);
      return { entry: null, expired: true };
    }
    return { entry, expired: false };
  }

  private clone(entry: MemoryEntry): MemoryEntry {
    return { ...entry, value: deepClone(entry.value), labels: [...entry.labels], memoryLabels: { ...entry.memoryLabels } };
  }

  private scopeEntries(scope: MemoryScopeRef, nowMs: number): MemoryEntry[] {
    const out: MemoryEntry[] = [];
    for (const [mapKey, entry] of this.entries) {
      if (
        entry.tenantKind !== scope.tenant.tenantKind ||
        entry.tenantId !== scope.tenant.tenantId ||
        entry.namespace !== scope.namespace ||
        entry.scopeKey !== scope.scopeKey
      ) {
        continue;
      }
      if (isExpired(entry, nowMs)) {
        this.entries.delete(mapKey);
        continue;
      }
      out.push(entry);
    }
    out.sort((a, b) => compareStrings(a.key, b.key));
    return out;
  }

  async get(scope: MemoryScopeRef, key: string, opts: MemoryReadOptions = {}): Promise<MemoryGetResult> {
    validateScope(scope);
    validateKey(key);
    const nowMs = resolveNowMs(opts.nowMs);
    const { entry, expired } = this.liveLookup(memKey(scope, key), nowMs);
    if (entry !== null) return { status: "found", entry: this.clone(entry) };
    return expired ? { status: "expired" } : { status: "not_found" };
  }

  async put(input: MemoryPutInput): Promise<MemoryEntry> {
    validateScope(input.scope);
    validateKey(input.key);
    assertJsonValue(input.value);
    const labels = validateLabels(input.labels);
    const memoryLabels = validateMemoryLabels(input.memoryLabels);
    const nowMs = resolveNowMs(input.nowMs);
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = computeExpiresAt(input, nowMs);
    if (input.expectedVersion !== undefined) validateVersionString(input.expectedVersion, "expected_version");
    const mapKey = memKey(input.scope, input.key);
    const { entry: existing } = this.liveLookup(mapKey, nowMs);
    if (input.createOnly === true && existing !== null) {
      fail("precondition_failed", "memory entry already exists (create_only)", {
        subcode: "create_only_conflict",
        details: { key: input.key, actual_version: existing.version },
      });
    }
    if (input.expectedVersion !== undefined) {
      if (existing === null || existing.version !== input.expectedVersion) {
        fail("precondition_failed", "memory version precondition failed", {
          subcode: "version_mismatch",
          details: { key: input.key, ...(existing !== null ? { actual_version: existing.version } : { actual_version: null }) },
        });
      }
    }
    const entry: MemoryEntry = {
      tenantKind: input.scope.tenant.tenantKind,
      tenantId: input.scope.tenant.tenantId,
      namespace: input.scope.namespace,
      scopeKey: input.scope.scopeKey,
      key: input.key,
      value: deepClone(input.value),
      labels,
      memoryLabels,
      version: existing === null ? "1" : String(Number(existing.version) + 1),
      expiresAt,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.entries.set(mapKey, entry);
    return this.clone(entry);
  }

  async cas(input: MemoryCasInput): Promise<MemoryEntry> {
    validateVersionString(input.expectedVersion, "expected_version");
    return this.put({
      scope: input.scope,
      key: input.key,
      value: input.value,
      expectedVersion: input.expectedVersion,
      ...(input.labels !== undefined ? { labels: input.labels } : {}),
      ...(input.memoryLabels !== undefined ? { memoryLabels: input.memoryLabels } : {}),
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.expiresAtIso !== undefined ? { expiresAtIso: input.expiresAtIso } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
  }

  async delete(scope: MemoryScopeRef, key: string, opts: MemoryDeleteOptions = {}): Promise<boolean> {
    validateScope(scope);
    validateKey(key);
    if (opts.expectedVersion !== undefined) validateVersionString(opts.expectedVersion, "expected_version");
    const nowMs = resolveNowMs(opts.nowMs);
    const mapKey = memKey(scope, key);
    const { entry } = this.liveLookup(mapKey, nowMs);
    if (entry === null) return false;
    if (opts.expectedVersion !== undefined && entry.version !== opts.expectedVersion) {
      fail("precondition_failed", "memory version precondition failed", {
        subcode: "version_mismatch",
        details: { key, actual_version: entry.version },
      });
    }
    this.entries.delete(mapKey);
    return true;
  }

  async list(scope: MemoryScopeRef, opts: MemoryListOptions = {}): Promise<MemoryListResult> {
    validateScope(scope);
    const nowMs = resolveNowMs(opts.nowMs);
    let all = this.scopeEntries(scope, nowMs);
    if (opts.prefix !== undefined) all = all.filter((e) => e.key.startsWith(opts.prefix as string));
    const { page, nextCursor } = pageEntries(all, opts);
    const result: MemoryListResult = {
      items: page.map((e) => ({
        key: e.key,
        version: e.version,
        labels: [...e.labels],
        memoryLabels: { ...e.memoryLabels },
        namespace: e.namespace,
        scopeKey: e.scopeKey,
        expiresAt: e.expiresAt,
        updatedAt: e.updatedAt,
      })),
    };
    if (nextCursor !== undefined) result.nextCursor = nextCursor;
    return result;
  }

  async query(scope: MemoryScopeRef, opts: MemoryQueryOptions = {}): Promise<MemoryQueryResult> {
    validateScope(scope);
    if (opts.predicate !== undefined) validateMemoryPredicate(opts.predicate);
    const nowMs = resolveNowMs(opts.nowMs);
    let all = this.scopeEntries(scope, nowMs);
    if (opts.predicate !== undefined) all = all.filter((e) => matchesMemoryPredicate(e, opts.predicate as MemoryPredicate));
    const { page, nextCursor } = pageEntries(all, opts);
    const result: MemoryQueryResult = { items: page.map((e) => this.clone(e)) };
    if (nextCursor !== undefined) result.nextCursor = nextCursor;
    return result;
  }
}

// ------------------------------------------------------------------ PostgreSQL

interface MemoryRow {
  tenant_kind: string;
  tenant_id: string;
  namespace: string;
  scope_key: string;
  key: string;
  value_json: unknown;
  labels: string[];
  memory_labels: Record<string, string> | null;
  version: string;
  expires_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const MEMORY_COLUMNS =
  "tenant_kind, tenant_id, namespace, scope_key, key, value_json, labels, memory_labels, version, expires_at, created_at, updated_at";

function isoOf(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function rowToEntry(row: MemoryRow): MemoryEntry {
  return {
    tenantKind: row.tenant_kind,
    tenantId: row.tenant_id,
    namespace: row.namespace as MemoryNamespace,
    scopeKey: row.scope_key,
    key: row.key,
    value: row.value_json === undefined ? null : deepClone(row.value_json),
    labels: [...(row.labels ?? [])],
    memoryLabels: { ...(row.memory_labels ?? {}) },
    version: String(row.version),
    expiresAt: row.expires_at === null ? null : isoOf(row.expires_at),
    createdAt: isoOf(row.created_at),
    updatedAt: isoOf(row.updated_at),
  };
}

async function withTenantTx<T>(pool: Pool, tenant: TenantRef, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_kind', $1, true), set_config('app.tenant_id', $2, true)", [
      tenant.tenantKind,
      tenant.tenantId,
    ]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const EXPIRED_ROW_DELETE =
  "DELETE FROM arp_memory_entries WHERE tenant_kind=$1 AND tenant_id=$2 AND namespace=$3 AND scope_key=$4 AND key=$5 AND expires_at IS NOT NULL AND expires_at <= $6";
const EXPIRED_SCOPE_DELETE =
  "DELETE FROM arp_memory_entries WHERE tenant_kind=$1 AND tenant_id=$2 AND namespace=$3 AND scope_key=$4 AND expires_at IS NOT NULL AND expires_at <= $5";

export class PgMemoryStore implements MemoryStore {
  readonly pool: Pool;
  private readonly ownedPool: boolean;

  constructor(opts: PgStoreOptions | string = {}) {
    const resolved = resolvePgPool(opts);
    this.pool = resolved.pool;
    this.ownedPool = resolved.owned;
  }

  async close(): Promise<void> {
    if (this.ownedPool) await this.pool.end();
  }

  private scopeParams(scope: MemoryScopeRef): unknown[] {
    return [scope.tenant.tenantKind, scope.tenant.tenantId, scope.namespace, scope.scopeKey];
  }

  async get(scope: MemoryScopeRef, key: string, opts: MemoryReadOptions = {}): Promise<MemoryGetResult> {
    validateScope(scope);
    validateKey(key);
    const nowMs = resolveNowMs(opts.nowMs);
    const nowIso = new Date(nowMs).toISOString();
    return withTenantTx(this.pool, scope.tenant, async (client) => {
      const res = await client.query<MemoryRow>(
        `SELECT ${MEMORY_COLUMNS} FROM arp_memory_entries WHERE tenant_kind=$1 AND tenant_id=$2 AND namespace=$3 AND scope_key=$4 AND key=$5`,
        [...this.scopeParams(scope), key],
      );
      const row = res.rows[0];
      if (row === undefined) return { status: "not_found" } as MemoryGetResult;
      const entry = rowToEntry(row);
      if (isExpired(entry, nowMs)) {
        await client.query(EXPIRED_ROW_DELETE, [...this.scopeParams(scope), key, nowIso]);
        return { status: "expired" } as MemoryGetResult;
      }
      return { status: "found", entry } as MemoryGetResult;
    });
  }

  async put(input: MemoryPutInput): Promise<MemoryEntry> {
    validateScope(input.scope);
    validateKey(input.key);
    assertJsonValue(input.value);
    const labels = validateLabels(input.labels);
    const memoryLabels = validateMemoryLabels(input.memoryLabels);
    const memoryLabelsJson = JSON.stringify(memoryLabels);
    const nowMs = resolveNowMs(input.nowMs);
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = computeExpiresAt(input, nowMs);
    if (input.expectedVersion !== undefined) validateVersionString(input.expectedVersion, "expected_version");
    const scope = input.scope;
    return withTenantTx(this.pool, scope.tenant, async (client) => {
      await client.query(EXPIRED_ROW_DELETE, [...this.scopeParams(scope), input.key, nowIso]);
      const valueJson = JSON.stringify(input.value);
      let res;
      if (input.expectedVersion !== undefined) {
        res = await client.query<MemoryRow>(
          `UPDATE arp_memory_entries
           SET value_json=$6::jsonb, labels=$7, memory_labels=$11::jsonb, expires_at=$8, version=version+1, updated_at=$9
           WHERE tenant_kind=$1 AND tenant_id=$2 AND namespace=$3 AND scope_key=$4 AND key=$5 AND version=$10
           RETURNING ${MEMORY_COLUMNS}`,
          [...this.scopeParams(scope), input.key, valueJson, labels, expiresAt, nowIso, input.expectedVersion, memoryLabelsJson],
        );
        if (res.rows[0] === undefined) {
          fail("precondition_failed", "memory version precondition failed", {
            subcode: "version_mismatch",
            details: { key: input.key },
          });
        }
      } else if (input.createOnly === true) {
        res = await client.query<MemoryRow>(
          `INSERT INTO arp_memory_entries (tenant_kind, tenant_id, namespace, scope_key, key, value_json, labels, memory_labels, version, expires_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$10::jsonb,1,$8,$9,$9)
           ON CONFLICT (tenant_kind, tenant_id, namespace, scope_key, key) DO NOTHING
           RETURNING ${MEMORY_COLUMNS}`,
          [...this.scopeParams(scope), input.key, valueJson, labels, expiresAt, nowIso, memoryLabelsJson],
        );
        if (res.rows[0] === undefined) {
          fail("precondition_failed", "memory entry already exists (create_only)", {
            subcode: "create_only_conflict",
            details: { key: input.key },
          });
        }
      } else {
        res = await client.query<MemoryRow>(
          `INSERT INTO arp_memory_entries (tenant_kind, tenant_id, namespace, scope_key, key, value_json, labels, memory_labels, version, expires_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$10::jsonb,1,$8,$9,$9)
           ON CONFLICT (tenant_kind, tenant_id, namespace, scope_key, key)
           DO UPDATE SET value_json=EXCLUDED.value_json, labels=EXCLUDED.labels, memory_labels=EXCLUDED.memory_labels, expires_at=EXCLUDED.expires_at,
                         version=arp_memory_entries.version+1, updated_at=EXCLUDED.updated_at
           RETURNING ${MEMORY_COLUMNS}`,
          [...this.scopeParams(scope), input.key, valueJson, labels, expiresAt, nowIso, memoryLabelsJson],
        );
      }
      const row = res.rows[0];
      if (row === undefined) throw new Error("memory put returned no row");
      return rowToEntry(row);
    });
  }

  async cas(input: MemoryCasInput): Promise<MemoryEntry> {
    validateVersionString(input.expectedVersion, "expected_version");
    return this.put({
      scope: input.scope,
      key: input.key,
      value: input.value,
      expectedVersion: input.expectedVersion,
      ...(input.labels !== undefined ? { labels: input.labels } : {}),
      ...(input.memoryLabels !== undefined ? { memoryLabels: input.memoryLabels } : {}),
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.expiresAtIso !== undefined ? { expiresAtIso: input.expiresAtIso } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
  }

  async delete(scope: MemoryScopeRef, key: string, opts: MemoryDeleteOptions = {}): Promise<boolean> {
    validateScope(scope);
    validateKey(key);
    if (opts.expectedVersion !== undefined) validateVersionString(opts.expectedVersion, "expected_version");
    const nowMs = resolveNowMs(opts.nowMs);
    const nowIso = new Date(nowMs).toISOString();
    return withTenantTx(this.pool, scope.tenant, async (client) => {
      await client.query(EXPIRED_ROW_DELETE, [...this.scopeParams(scope), key, nowIso]);
      if (opts.expectedVersion !== undefined) {
        const res = await client.query(
          "DELETE FROM arp_memory_entries WHERE tenant_kind=$1 AND tenant_id=$2 AND namespace=$3 AND scope_key=$4 AND key=$5 AND version=$6",
          [...this.scopeParams(scope), key, opts.expectedVersion],
        );
        if ((res.rowCount ?? 0) > 0) return true;
        const existing = await client.query(
          "SELECT version FROM arp_memory_entries WHERE tenant_kind=$1 AND tenant_id=$2 AND namespace=$3 AND scope_key=$4 AND key=$5",
          [...this.scopeParams(scope), key],
        );
        if (existing.rows[0] !== undefined) {
          fail("precondition_failed", "memory version precondition failed", {
            subcode: "version_mismatch",
            details: { key, actual_version: String((existing.rows[0] as { version: string }).version) },
          });
        }
        return false;
      }
      const res = await client.query(
        "DELETE FROM arp_memory_entries WHERE tenant_kind=$1 AND tenant_id=$2 AND namespace=$3 AND scope_key=$4 AND key=$5",
        [...this.scopeParams(scope), key],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  private async liveScopeEntries(scope: MemoryScopeRef, nowMs: number): Promise<MemoryEntry[]> {
    return withTenantTx(this.pool, scope.tenant, async (client) => {
      await client.query(EXPIRED_SCOPE_DELETE, [...this.scopeParams(scope), new Date(nowMs).toISOString()]);
      const res = await client.query<MemoryRow>(
        `SELECT ${MEMORY_COLUMNS} FROM arp_memory_entries WHERE tenant_kind=$1 AND tenant_id=$2 AND namespace=$3 AND scope_key=$4`,
        this.scopeParams(scope),
      );
      const entries = res.rows.map(rowToEntry);
      // JS sort: code-unit order identical to the in-memory store (S-056 parity).
      entries.sort((a, b) => compareStrings(a.key, b.key));
      return entries;
    });
  }

  async list(scope: MemoryScopeRef, opts: MemoryListOptions = {}): Promise<MemoryListResult> {
    validateScope(scope);
    const nowMs = resolveNowMs(opts.nowMs);
    let all = await this.liveScopeEntries(scope, nowMs);
    if (opts.prefix !== undefined) all = all.filter((e) => e.key.startsWith(opts.prefix as string));
    const { page, nextCursor } = pageEntries(all, opts);
    const result: MemoryListResult = {
      items: page.map((e) => ({
        key: e.key,
        version: e.version,
        labels: [...e.labels],
        memoryLabels: { ...e.memoryLabels },
        namespace: e.namespace,
        scopeKey: e.scopeKey,
        expiresAt: e.expiresAt,
        updatedAt: e.updatedAt,
      })),
    };
    if (nextCursor !== undefined) result.nextCursor = nextCursor;
    return result;
  }

  async query(scope: MemoryScopeRef, opts: MemoryQueryOptions = {}): Promise<MemoryQueryResult> {
    validateScope(scope);
    if (opts.predicate !== undefined) validateMemoryPredicate(opts.predicate);
    const nowMs = resolveNowMs(opts.nowMs);
    let all = await this.liveScopeEntries(scope, nowMs);
    if (opts.predicate !== undefined) all = all.filter((e) => matchesMemoryPredicate(e, opts.predicate as MemoryPredicate));
    const { page, nextCursor } = pageEntries(all, opts);
    const result: MemoryQueryResult = { items: page };
    if (nextCursor !== undefined) result.nextCursor = nextCursor;
    return result;
  }
}

// ------------------------------------------------------------------- artifacts

function validateArtifactId(artifactId: string): string {
  if (typeof artifactId !== "string" || artifactId === "" || artifactId.length > 128) {
    fail("invalid_argument", "artifact_id must be a string of 1..128 characters", { subcode: "invalid_artifact_id" });
  }
  if (artifactId.includes("/") || artifactId.includes("\\") || artifactId.includes("\u0000")) {
    fail("invalid_argument", "artifact_id must not contain path separators", { subcode: "invalid_artifact_id" });
  }
  return artifactId;
}

function validateContentType(contentType: string | null | undefined): string | null {
  if (contentType === undefined || contentType === null) return null;
  if (typeof contentType !== "string" || contentType.length > 255 || /[\r\n\u0000]/.test(contentType)) {
    fail("invalid_argument", "content_type must be a short string without CR/LF", { subcode: "invalid_content_type" });
  }
  // Stored verbatim as UNTRUSTED metadata; never interpreted (no routing/execution).
  return contentType;
}

async function consumeChunks(
  data: ArtifactChunkInput,
  maxBytes: number | undefined,
): Promise<{ buffer: Buffer; sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  const chunks: Buffer[] = [];
  let total = 0;
  const push = (chunk: Uint8Array): void => {
    if (!(chunk instanceof Uint8Array)) fail("invalid_argument", "artifact chunks must be bytes", { subcode: "invalid_chunk" });
    total += chunk.length;
    if (maxBytes !== undefined && total > maxBytes) {
      fail("payload_too_large", `artifact exceeds size cap of ${maxBytes} bytes`, { subcode: "artifact_too_large", details: { max_bytes: maxBytes } });
    }
    hash.update(chunk);
    chunks.push(Buffer.from(chunk));
  };
  if (data instanceof Uint8Array) {
    push(data);
  } else if (typeof (data as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function") {
    for await (const chunk of data as AsyncIterable<Uint8Array>) push(chunk);
  } else if (typeof (data as Iterable<Uint8Array>)[Symbol.iterator] === "function") {
    for (const chunk of data as Iterable<Uint8Array>) push(chunk);
  } else {
    fail("invalid_argument", "artifact data must be bytes or a chunk iterable", { subcode: "invalid_chunk" });
  }
  return { buffer: Buffer.concat(chunks, total), sha256: hash.digest("hex"), bytes: total };
}

function validateExpectedSha(expected: string | undefined, computed: string): void {
  if (expected === undefined) return;
  const normalized = expected.toLowerCase();
  if (!SHA256_RE.test(normalized)) fail("invalid_argument", "expected sha256 must be 64 hex characters", { subcode: "invalid_sha256" });
  if (normalized !== computed) {
    fail("invalid_argument", "artifact sha256 mismatch", {
      subcode: "sha256_mismatch",
      details: { expected_sha256: normalized, computed_sha256: computed },
    });
  }
}

function validateRange(opts: ArtifactGetOptions, size: number): { offset: number; length: number } {
  const offset = opts.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) fail("invalid_argument", "artifact offset must be a non-negative integer", { subcode: "invalid_range" });
  if (opts.length !== undefined && (!Number.isInteger(opts.length) || opts.length < 0)) {
    fail("invalid_argument", "artifact length must be a non-negative integer", { subcode: "invalid_range" });
  }
  const start = Math.min(offset, size);
  const length = Math.min(opts.length ?? size - start, size - start);
  return { offset: start, length };
}

function artifactPage<T extends { artifactId: string }>(sorted: T[], opts: ArtifactListOptions): { page: T[]; nextCursor?: string } {
  const limit = normalizeLimit(opts.limit);
  let rest = sorted;
  if (opts.prefix !== undefined) rest = rest.filter((e) => e.artifactId.startsWith(opts.prefix as string));
  const cursor = validateCursor(opts.cursor);
  if (cursor !== undefined) rest = rest.filter((e) => compareStrings(e.artifactId, cursor) > 0);
  const page = rest.slice(0, limit);
  const result: { page: T[]; nextCursor?: string } = { page };
  const last = page[page.length - 1];
  if (last !== undefined && rest.length > page.length) result.nextCursor = last.artifactId;
  return result;
}

function integrityError(artifactId: string): HostError {
  return new HostError(
    makeErrorBody("internal", `artifact ${artifactId} failed integrity verification`, {
      subcode: "artifact_integrity_failed",
      details: { artifact_id: artifactId },
    }),
  );
}

// --------------------------------------------------------------- in-memory art

interface MemArtifactRecord {
  meta: ArtifactMeta;
  data: Buffer;
}

export class InMemoryArtifactStore implements ArtifactStore {
  private readonly byId = new Map<string, MemArtifactRecord>();
  private readonly bySha = new Map<string, string>();

  private idKey(tenant: TenantRef, artifactId: string): string {
    return `${tenant.tenantKind}\u0000${tenant.tenantId}\u0000${artifactId}`;
  }

  private shaKey(tenant: TenantRef, sha256: string): string {
    return `${tenant.tenantKind}\u0000${tenant.tenantId}\u0000${sha256}`;
  }

  async put(input: ArtifactPutInput): Promise<ArtifactPutResult> {
    const contentType = validateContentType(input.contentType);
    const labels = validateLabels(input.labels);
    if (input.artifactId !== undefined) validateArtifactId(input.artifactId);
    const { buffer, sha256, bytes } = await consumeChunks(input.data, input.maxBytes);
    validateExpectedSha(input.expectedSha256, sha256);
    const tenant = input.tenant;
    if (input.artifactId !== undefined) {
      const existing = this.byId.get(this.idKey(tenant, input.artifactId));
      if (existing !== undefined) {
        if (existing.meta.sha256 !== sha256) {
          fail("precondition_failed", "artifact_id already exists with different content", {
            subcode: "artifact_id_conflict",
            details: { artifact_id: input.artifactId },
          });
        }
        return { artifactId: existing.meta.artifactId, sha256, bytes, deduplicated: true, contentType: existing.meta.contentType, labels: [...existing.meta.labels], createdAt: existing.meta.createdAt };
      }
    }
    const existingId = this.bySha.get(this.shaKey(tenant, sha256));
    if (existingId !== undefined) {
      const existing = this.byId.get(this.idKey(tenant, existingId)) as MemArtifactRecord;
      return { artifactId: existing.meta.artifactId, sha256, bytes, deduplicated: true, contentType: existing.meta.contentType, labels: [...existing.meta.labels], createdAt: existing.meta.createdAt };
    }
    const artifactId = input.artifactId ?? randomUUID();
    const nowMs = resolveNowMs(input.nowMs);
    const meta: ArtifactMeta = {
      tenantKind: tenant.tenantKind,
      tenantId: tenant.tenantId,
      artifactId,
      sha256,
      sizeBytes: bytes,
      contentType,
      labels,
      createdAt: new Date(nowMs).toISOString(),
    };
    this.byId.set(this.idKey(tenant, artifactId), { meta, data: Buffer.from(buffer) });
    this.bySha.set(this.shaKey(tenant, sha256), artifactId);
    return { artifactId, sha256, bytes, deduplicated: false, contentType, labels: [...labels], createdAt: meta.createdAt };
  }

  async get(tenant: TenantRef, artifactId: string, opts: ArtifactGetOptions = {}): Promise<ArtifactGetResult | null> {
    validateArtifactId(artifactId);
    const rec = this.byId.get(this.idKey(tenant, artifactId));
    if (rec === undefined) return null;
    const computed = createHash("sha256").update(rec.data).digest("hex");
    if (computed !== rec.meta.sha256 || rec.data.length !== rec.meta.sizeBytes) throw integrityError(artifactId);
    const { offset, length } = validateRange(opts, rec.meta.sizeBytes);
    return {
      meta: { ...rec.meta, labels: [...rec.meta.labels] },
      data: Buffer.from(rec.data.subarray(offset, offset + length)),
      offset,
      length,
      sha256: rec.meta.sha256,
      bytes: rec.meta.sizeBytes,
    };
  }

  async list(tenant: TenantRef, opts: ArtifactListOptions = {}): Promise<ArtifactListResult> {
    const all = [...this.byId.values()]
      .filter((r) => r.meta.tenantKind === tenant.tenantKind && r.meta.tenantId === tenant.tenantId)
      .map((r) => ({ ...r.meta, labels: [...r.meta.labels] }))
      .sort((a, b) => compareStrings(a.artifactId, b.artifactId));
    const { page, nextCursor } = artifactPage(all, opts);
    const result: ArtifactListResult = { items: page };
    if (nextCursor !== undefined) result.nextCursor = nextCursor;
    return result;
  }

  async delete(tenant: TenantRef, artifactId: string): Promise<boolean> {
    validateArtifactId(artifactId);
    const key = this.idKey(tenant, artifactId);
    const rec = this.byId.get(key);
    if (rec === undefined) return false;
    this.byId.delete(key);
    this.bySha.delete(this.shaKey(tenant, rec.meta.sha256));
    return true;
  }
}

// ------------------------------------------------------------------ PG art

interface ArtifactRow {
  tenant_kind: string;
  tenant_id: string;
  artifact_id: string;
  sha256: string;
  size_bytes: string;
  content_type: string | null;
  data: Buffer;
  labels: string[];
  created_at: Date | string;
}

const ARTIFACT_META_COLUMNS = "tenant_kind, tenant_id, artifact_id, sha256, size_bytes, content_type, labels, created_at";

function rowToMeta(row: ArtifactRow): ArtifactMeta {
  return {
    tenantKind: row.tenant_kind,
    tenantId: row.tenant_id,
    artifactId: row.artifact_id,
    sha256: row.sha256,
    sizeBytes: Number(row.size_bytes),
    contentType: row.content_type,
    labels: [...(row.labels ?? [])],
    createdAt: isoOf(row.created_at),
  };
}

export class PgArtifactStore implements ArtifactStore {
  readonly pool: Pool;
  private readonly ownedPool: boolean;

  constructor(opts: PgStoreOptions | string = {}) {
    const resolved = resolvePgPool(opts);
    this.pool = resolved.pool;
    this.ownedPool = resolved.owned;
  }

  async close(): Promise<void> {
    if (this.ownedPool) await this.pool.end();
  }

  async put(input: ArtifactPutInput): Promise<ArtifactPutResult> {
    const contentType = validateContentType(input.contentType);
    const labels = validateLabels(input.labels);
    if (input.artifactId !== undefined) validateArtifactId(input.artifactId);
    const { buffer, sha256, bytes } = await consumeChunks(input.data, input.maxBytes);
    validateExpectedSha(input.expectedSha256, sha256);
    const tenant = input.tenant;
    const candidateId = input.artifactId ?? randomUUID();
    const nowMs = resolveNowMs(input.nowMs);
    const createdAt = new Date(nowMs).toISOString();
    try {
      return await withTenantTx(this.pool, tenant, async (client) => {
        if (input.artifactId !== undefined) {
          const byId = await client.query<ArtifactRow>(
            `SELECT ${ARTIFACT_META_COLUMNS}, data FROM arp_artifacts WHERE tenant_kind=$1 AND tenant_id=$2 AND artifact_id=$3`,
            [tenant.tenantKind, tenant.tenantId, input.artifactId],
          );
          const existing = byId.rows[0];
          if (existing !== undefined) {
            if (existing.sha256 !== sha256) {
              fail("precondition_failed", "artifact_id already exists with different content", {
                subcode: "artifact_id_conflict",
                details: { artifact_id: input.artifactId },
              });
            }
            const meta = rowToMeta(existing);
            return { artifactId: meta.artifactId, sha256, bytes, deduplicated: true, contentType: meta.contentType, labels: meta.labels, createdAt: meta.createdAt };
          }
        }
        const bySha = await client.query<ArtifactRow>(
          `SELECT ${ARTIFACT_META_COLUMNS}, data FROM arp_artifacts WHERE tenant_kind=$1 AND tenant_id=$2 AND sha256=$3`,
          [tenant.tenantKind, tenant.tenantId, sha256],
        );
        const existingBySha = bySha.rows[0];
        if (existingBySha !== undefined) {
          const meta = rowToMeta(existingBySha);
          return { artifactId: meta.artifactId, sha256, bytes, deduplicated: true, contentType: meta.contentType, labels: meta.labels, createdAt: meta.createdAt };
        }
        const inserted = await client.query<ArtifactRow>(
          `INSERT INTO arp_artifacts (tenant_kind, tenant_id, artifact_id, sha256, size_bytes, content_type, data, labels, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           RETURNING ${ARTIFACT_META_COLUMNS}`,
          [tenant.tenantKind, tenant.tenantId, candidateId, sha256, bytes, contentType, buffer, labels, createdAt],
        );
        const row = inserted.rows[0];
        if (row === undefined) throw new Error("artifact insert returned no row");
        const meta = rowToMeta(row);
        return { artifactId: meta.artifactId, sha256: meta.sha256, bytes: meta.sizeBytes, deduplicated: false, contentType: meta.contentType, labels: meta.labels, createdAt: meta.createdAt };
      });
    } catch (err) {
      // Concurrent same-content put raced the pre-check: the winner is stored now.
      const pgCode = (err as { code?: string }).code;
      if (pgCode === "23505") {
        const existing = await this.getMetaBySha(tenant, sha256);
        if (existing !== null) {
          return { artifactId: existing.artifactId, sha256, bytes, deduplicated: true, contentType: existing.contentType, labels: [...existing.labels], createdAt: existing.createdAt };
        }
        fail("precondition_failed", "artifact_id already exists with different content", { subcode: "artifact_id_conflict" });
      }
      throw err;
    }
  }

  private async getMetaBySha(tenant: TenantRef, sha256: string): Promise<ArtifactMeta | null> {
    return withTenantTx(this.pool, tenant, async (client) => {
      const res = await client.query<ArtifactRow>(
        `SELECT ${ARTIFACT_META_COLUMNS} FROM arp_artifacts WHERE tenant_kind=$1 AND tenant_id=$2 AND sha256=$3`,
        [tenant.tenantKind, tenant.tenantId, sha256],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToMeta(row);
    });
  }

  async get(tenant: TenantRef, artifactId: string, opts: ArtifactGetOptions = {}): Promise<ArtifactGetResult | null> {
    validateArtifactId(artifactId);
    return withTenantTx(this.pool, tenant, async (client) => {
      const res = await client.query<ArtifactRow>(
        `SELECT ${ARTIFACT_META_COLUMNS}, data FROM arp_artifacts WHERE tenant_kind=$1 AND tenant_id=$2 AND artifact_id=$3`,
        [tenant.tenantKind, tenant.tenantId, artifactId],
      );
      const row = res.rows[0];
      if (row === undefined) return null;
      const meta = rowToMeta(row);
      const data = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data as unknown as Uint8Array);
      const computed = createHash("sha256").update(data).digest("hex");
      if (computed !== meta.sha256 || data.length !== meta.sizeBytes) throw integrityError(artifactId);
      const { offset, length } = validateRange(opts, meta.sizeBytes);
      return {
        meta,
        data: Buffer.from(data.subarray(offset, offset + length)),
        offset,
        length,
        sha256: meta.sha256,
        bytes: meta.sizeBytes,
      };
    });
  }

  async list(tenant: TenantRef, opts: ArtifactListOptions = {}): Promise<ArtifactListResult> {
    return withTenantTx(this.pool, tenant, async (client) => {
      const res = await client.query<ArtifactRow>(
        `SELECT ${ARTIFACT_META_COLUMNS} FROM arp_artifacts WHERE tenant_kind=$1 AND tenant_id=$2`,
        [tenant.tenantKind, tenant.tenantId],
      );
      const all = res.rows.map(rowToMeta).sort((a, b) => compareStrings(a.artifactId, b.artifactId));
      const { page, nextCursor } = artifactPage(all, opts);
      const result: ArtifactListResult = { items: page };
      if (nextCursor !== undefined) result.nextCursor = nextCursor;
      return result;
    });
  }

  async delete(tenant: TenantRef, artifactId: string): Promise<boolean> {
    validateArtifactId(artifactId);
    return withTenantTx(this.pool, tenant, async (client) => {
      const res = await client.query("DELETE FROM arp_artifacts WHERE tenant_kind=$1 AND tenant_id=$2 AND artifact_id=$3", [
        tenant.tenantKind,
        tenant.tenantId,
        artifactId,
      ]);
      return (res.rowCount ?? 0) > 0;
    });
  }
}
