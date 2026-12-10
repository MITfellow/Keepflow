/**
 * TriggerStore implementations + cron subset parser (SDK M5, migration 0004).
 *
 * Cron subset (documented, deliberately small): five fields
 * `minute hour day-of-month month day-of-week`; each field supports
 * star, star/step, single value, range, range/step, value/step
 * (= value-max/step), and comma lists of those. Day-of-week 0-7
 * (7 = Sunday, normalised to 0). When both
 * day-of-month and day-of-week are restricted, standard cron OR semantics
 * apply. Timezone is an IANA name resolved via Intl at match time.
 * Names (JAN/MON), `@daily` macros, seconds fields, and `L`/`W`/`#`
 * extensions are NOT supported and are rejected at parse time.
 * Firing is tick-driven in the coordinator (due-scan each tick), never a
 * background timer in this host.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import { resolvePgPool, type PgStoreOptions } from "./history-pg.js";
import {
  HostError,
  deepClone,
  makeErrorBody,
  type DeadLetterRecord,
  type TenantRef,
  type TriggerRecord,
  type TriggerStore,
} from "./ports.js";

/** SHA-256 hex of a webhook token — the only form ever persisted (M-3). */
export function hashWebhookToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function fail(
  code: string,
  message: string,
  opts: { retryable?: boolean; subcode?: string; details?: Record<string, unknown> } = {},
): never {
  throw new HostError(makeErrorBody(code, message, opts));
}

// ---------------------------------------------------------------------- cron

export interface ParsedCron {
  minute: ReadonlySet<number>;
  hour: ReadonlySet<number>;
  dayOfMonth: ReadonlySet<number>;
  month: ReadonlySet<number>;
  dayOfWeek: ReadonlySet<number>;
  domStar: boolean;
  dowStar: boolean;
}

const FIELD_RANGES: ReadonlyArray<{ min: number; max: number; name: string }> = [
  { min: 0, max: 59, name: "minute" },
  { min: 0, max: 23, name: "hour" },
  { min: 1, max: 31, name: "day-of-month" },
  { min: 1, max: 12, name: "month" },
  { min: 0, max: 7, name: "day-of-week" },
];

function parseField(raw: string, range: { min: number; max: number; name: string }): { set: Set<number>; star: boolean } {
  const set = new Set<number>();
  const add = (v: number): void => {
    const norm = range.name === "day-of-week" && v === 7 ? 0 : v;
    set.add(norm);
  };
  for (const part of raw.split(",")) {
    if (part === "") fail("invalid_argument", `cron ${range.name} field has an empty list element`, { subcode: "invalid_cron" });
    if (!/^[0-9*\/-]+$/.test(part)) {
      fail("invalid_argument", `cron ${range.name} field "${part}" is outside the supported subset`, { subcode: "invalid_cron" });
    }
    const slash = part.split("/");
    if (slash.length > 2) fail("invalid_argument", `cron ${range.name} field "${part}" is malformed`, { subcode: "invalid_cron" });
    const base = slash[0] as string;
    let step = 1;
    if (slash.length === 2) {
      step = Number(slash[1]);
      if (!Number.isInteger(step) || step < 1) {
        fail("invalid_argument", `cron ${range.name} step must be a positive integer`, { subcode: "invalid_cron" });
      }
    }
    let lo: number;
    let hi: number;
    if (base === "*") {
      lo = range.min;
      hi = range.max;
    } else if (base.includes("-")) {
      const ab = base.split("-");
      if (ab.length !== 2 || ab[0] === "" || ab[1] === "") {
        fail("invalid_argument", `cron ${range.name} range "${base}" is malformed`, { subcode: "invalid_cron" });
      }
      lo = Number(ab[0]);
      hi = Number(ab[1]);
    } else {
      lo = Number(base);
      hi = slash.length === 2 ? range.max : lo;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < range.min || hi > range.max || lo > hi) {
      fail("invalid_argument", `cron ${range.name} field "${part}" is outside ${range.min}-${range.max}`, { subcode: "invalid_cron" });
    }
    for (let v = lo; v <= hi; v += step) add(v);
  }
  return { set, star: raw === "*" || raw.startsWith("*/") };
}

/** Parse + validate a cron expression in the documented subset. Throws HostError(invalid_argument). */
export function parseCron(expr: string): ParsedCron {
  if (typeof expr !== "string" || expr.trim() === "") {
    fail("invalid_argument", "cron expression must be a non-empty string", { subcode: "invalid_cron" });
  }
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    fail("invalid_argument", `cron expression must have 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`, {
      subcode: "invalid_cron",
    });
  }
  const parsed = fields.map((f, i) => parseField(f, FIELD_RANGES[i] as (typeof FIELD_RANGES)[number]));
  return {
    minute: (parsed[0] as { set: Set<number> }).set,
    hour: (parsed[1] as { set: Set<number> }).set,
    dayOfMonth: (parsed[2] as { set: Set<number> }).set,
    month: (parsed[3] as { set: Set<number> }).set,
    dayOfWeek: (parsed[4] as { set: Set<number> }).set,
    domStar: (parsed[2] as { star: boolean }).star,
    dowStar: (parsed[4] as { star: boolean }).star,
  };
}

const WEEKDAY_NUM: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Validate an IANA timezone name via Intl (throws HostError(invalid_argument)). */
export function validateTimezone(tz: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    fail("invalid_argument", `unknown timezone: ${tz}`, { subcode: "invalid_timezone" });
  }
  return tz;
}

/** Does the cron expression match the wall-clock minute containing instantMs in tz? */
export function cronMatches(parsed: ParsedCron, tz: string, instantMs: number): boolean {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    minute: "2-digit",
    hour: "2-digit",
    day: "2-digit",
    month: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(instantMs))) parts[p.type] = p.value;
  const minute = Number(parts["minute"]);
  const hour = Number(parts["hour"]);
  const dom = Number(parts["day"]);
  const month = Number(parts["month"]);
  const dow = WEEKDAY_NUM[parts["weekday"] ?? ""];
  if (dow === undefined) return false;
  if (!parsed.minute.has(minute) || !parsed.hour.has(hour) || !parsed.month.has(month)) return false;
  const domMatch = parsed.dayOfMonth.has(dom);
  const dowMatch = parsed.dayOfWeek.has(dow);
  if (parsed.domStar || parsed.dowStar) return domMatch && dowMatch;
  return domMatch || dowMatch;
}

// ------------------------------------------------------------------ in-memory

function triggerKey(tenant: TenantRef, triggerId: string): string {
  return `${tenant.tenantKind}\u0000${tenant.tenantId}\u0000${triggerId}`;
}

export class InMemoryTriggerStore implements TriggerStore {
  private readonly byId = new Map<string, TriggerRecord>();
  private readonly deadLetters: DeadLetterRecord[] = [];

  async put(rec: TriggerRecord): Promise<TriggerRecord> {
    const stored = deepClone(rec);
    if (stored.webhookToken !== undefined) stored.webhookToken = hashWebhookToken(stored.webhookToken);
    this.byId.set(triggerKey({ tenantKind: rec.tenantKind as TenantRef["tenantKind"], tenantId: rec.tenantId }, rec.triggerId), stored);
    return deepClone(stored);
  }

  async get(tenant: TenantRef, triggerId: string): Promise<TriggerRecord | null> {
    const rec = this.byId.get(triggerKey(tenant, triggerId));
    return rec === undefined ? null : deepClone(rec);
  }

  async delete(tenant: TenantRef, triggerId: string): Promise<boolean> {
    return this.byId.delete(triggerKey(tenant, triggerId));
  }

  async findByToken(tenant: TenantRef, token: string): Promise<TriggerRecord | null> {
    const wanted = Buffer.from(hashWebhookToken(token), "utf8");
    for (const rec of this.byId.values()) {
      if (rec.webhookToken === undefined) continue;
      const stored = Buffer.from(rec.webhookToken, "utf8");
      const equal = stored.length === wanted.length && timingSafeEqual(stored, wanted);
      if (equal && rec.tenantKind === tenant.tenantKind && rec.tenantId === tenant.tenantId) {
        return deepClone(rec);
      }
    }
    return null;
  }

  async listByTenant(tenant: TenantRef): Promise<TriggerRecord[]> {
    const out = [...this.byId.values()].filter((r) => r.tenantKind === tenant.tenantKind && r.tenantId === tenant.tenantId);
    out.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.triggerId < b.triggerId ? -1 : 1));
    return out.map((r) => deepClone(r));
  }

  async touchFired(tenant: TenantRef, triggerId: string, atIso: string): Promise<void> {
    const rec = this.byId.get(triggerKey(tenant, triggerId));
    if (rec !== undefined) rec.lastFiredAt = atIso;
  }

  async insertDeadLetter(rec: DeadLetterRecord): Promise<DeadLetterRecord> {
    const stored = deepClone(rec);
    this.deadLetters.push(stored);
    return deepClone(stored);
  }

  async listDeadLetters(tenant: TenantRef, limit = 100): Promise<DeadLetterRecord[]> {
    return this.deadLetters
      .filter((d) => d.tenantKind === tenant.tenantKind && d.tenantId === tenant.tenantId)
      .slice(-limit)
      .map((d) => deepClone(d));
  }

  async close(): Promise<void> {
    this.byId.clear();
    this.deadLetters.length = 0;
  }
}

// ------------------------------------------------------------------ PostgreSQL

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

interface TriggerRow {
  tenant_kind: string;
  tenant_id: string;
  trigger_id: string;
  owner_run_id: string;
  kind: string;
  cron_expr: string | null;
  timezone: string | null;
  path: string | null;
  webhook_token: string | null;
  event_name: string | null;
  concurrency_key: string | null;
  overlap_mode: string;
  overlap_max_depth: number | null;
  overlap_window_ms: string | null;
  input_json: unknown;
  enabled: boolean;
  last_fired_at: Date | string | null;
  created_at: Date | string;
}

const TRIGGER_COLUMNS =
  "tenant_kind, tenant_id, trigger_id, owner_run_id, kind, cron_expr, timezone, path, webhook_token, event_name, concurrency_key, overlap_mode, overlap_max_depth, overlap_window_ms, input_json, enabled, last_fired_at, created_at";

function isoOf(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function rowToTrigger(row: TriggerRow): TriggerRecord {
  return {
    triggerId: row.trigger_id,
    tenantKind: row.tenant_kind,
    tenantId: row.tenant_id,
    ownerRunId: row.owner_run_id,
    kind: row.kind as TriggerRecord["kind"],
    ...(row.cron_expr !== null ? { cron: row.cron_expr } : {}),
    ...(row.timezone !== null ? { timezone: row.timezone } : {}),
    ...(row.path !== null ? { path: row.path } : {}),
    ...(row.webhook_token !== null ? { webhookToken: row.webhook_token } : {}),
    ...(row.event_name !== null ? { eventName: row.event_name } : {}),
    ...(row.concurrency_key !== null ? { concurrencyKey: row.concurrency_key } : {}),
    overlapPolicy: {
      mode: row.overlap_mode as TriggerRecord["overlapPolicy"]["mode"],
      ...(row.overlap_max_depth !== null ? { maxDepth: row.overlap_max_depth } : {}),
      ...(row.overlap_window_ms !== null ? { windowMs: Number(row.overlap_window_ms) } : {}),
    },
    input: row.input_json === undefined ? null : deepClone(row.input_json),
    enabled: row.enabled,
    lastFiredAt: row.last_fired_at === null ? null : isoOf(row.last_fired_at),
    createdAt: isoOf(row.created_at),
  };
}

export class PgTriggerStore implements TriggerStore {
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

  async put(rec: TriggerRecord): Promise<TriggerRecord> {
    const tenant: TenantRef = { tenantKind: rec.tenantKind as TenantRef["tenantKind"], tenantId: rec.tenantId };
    return withTenantTx(this.pool, tenant, async (client) => {
      const res = await client.query<TriggerRow>(
        `INSERT INTO arp_triggers (tenant_kind, tenant_id, trigger_id, owner_run_id, kind, cron_expr, timezone, path, webhook_token, event_name, concurrency_key, overlap_mode, overlap_max_depth, overlap_window_ms, input_json, enabled, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17)
         ON CONFLICT (tenant_kind, tenant_id, trigger_id)
         DO UPDATE SET owner_run_id=EXCLUDED.owner_run_id, kind=EXCLUDED.kind, cron_expr=EXCLUDED.cron_expr, timezone=EXCLUDED.timezone,
           path=EXCLUDED.path, webhook_token=EXCLUDED.webhook_token, event_name=EXCLUDED.event_name, concurrency_key=EXCLUDED.concurrency_key,
           overlap_mode=EXCLUDED.overlap_mode, overlap_max_depth=EXCLUDED.overlap_max_depth, overlap_window_ms=EXCLUDED.overlap_window_ms,
           input_json=EXCLUDED.input_json, enabled=EXCLUDED.enabled, updated_at=now()
         RETURNING ${TRIGGER_COLUMNS}`,
        [
          rec.tenantKind,
          rec.tenantId,
          rec.triggerId,
          rec.ownerRunId,
          rec.kind,
          rec.cron ?? null,
          rec.timezone ?? null,
          rec.path ?? null,
          rec.webhookToken !== undefined ? hashWebhookToken(rec.webhookToken) : null,
          rec.eventName ?? null,
          rec.concurrencyKey ?? null,
          rec.overlapPolicy.mode,
          rec.overlapPolicy.maxDepth ?? null,
          rec.overlapPolicy.windowMs ?? null,
          JSON.stringify(rec.input ?? null),
          rec.enabled,
          rec.createdAt,
        ],
      );
      return rowToTrigger(res.rows[0] as TriggerRow);
    });
  }

  async get(tenant: TenantRef, triggerId: string): Promise<TriggerRecord | null> {
    return withTenantTx(this.pool, tenant, async (client) => {
      const res = await client.query<TriggerRow>(
        `SELECT ${TRIGGER_COLUMNS} FROM arp_triggers WHERE tenant_kind=$1 AND tenant_id=$2 AND trigger_id=$3`,
        [tenant.tenantKind, tenant.tenantId, triggerId],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToTrigger(row);
    });
  }

  async delete(tenant: TenantRef, triggerId: string): Promise<boolean> {
    return withTenantTx(this.pool, tenant, async (client) => {
      const res = await client.query("DELETE FROM arp_triggers WHERE tenant_kind=$1 AND tenant_id=$2 AND trigger_id=$3", [
        tenant.tenantKind,
        tenant.tenantId,
        triggerId,
      ]);
      return (res.rowCount ?? 0) > 0;
    });
  }

  async findByToken(tenant: TenantRef, token: string): Promise<TriggerRecord | null> {
    return withTenantTx(this.pool, tenant, async (client) => {
      const res = await client.query<TriggerRow>(
        `SELECT ${TRIGGER_COLUMNS} FROM arp_triggers WHERE tenant_kind=$1 AND tenant_id=$2 AND webhook_token=$3`,
        [tenant.tenantKind, tenant.tenantId, hashWebhookToken(token)],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToTrigger(row);
    });
  }

  async listByTenant(tenant: TenantRef): Promise<TriggerRecord[]> {
    return withTenantTx(this.pool, tenant, async (client) => {
      const res = await client.query<TriggerRow>(
        `SELECT ${TRIGGER_COLUMNS} FROM arp_triggers WHERE tenant_kind=$1 AND tenant_id=$2 ORDER BY created_at, trigger_id`,
        [tenant.tenantKind, tenant.tenantId],
      );
      return res.rows.map(rowToTrigger);
    });
  }

  async touchFired(tenant: TenantRef, triggerId: string, atIso: string): Promise<void> {
    await withTenantTx(this.pool, tenant, async (client) => {
      await client.query("UPDATE arp_triggers SET last_fired_at=$4, updated_at=now() WHERE tenant_kind=$1 AND tenant_id=$2 AND trigger_id=$3", [
        tenant.tenantKind,
        tenant.tenantId,
        triggerId,
        atIso,
      ]);
    });
  }

  async insertDeadLetter(rec: DeadLetterRecord): Promise<DeadLetterRecord> {
    const tenant: TenantRef = { tenantKind: rec.tenantKind as TenantRef["tenantKind"], tenantId: rec.tenantId };
    return withTenantTx(this.pool, tenant, async (client) => {
      await client.query(
        "INSERT INTO arp_dead_letters (dead_letter_id, tenant_kind, tenant_id, trigger_id, payload_json, error_code, error_message, created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)",
        [rec.deadLetterId, rec.tenantKind, rec.tenantId, rec.triggerId, JSON.stringify(rec.payload ?? null), rec.error.code, rec.error.message, rec.createdAt],
      );
      return deepClone(rec);
    });
  }

  async listDeadLetters(tenant: TenantRef, limit = 100): Promise<DeadLetterRecord[]> {
    return withTenantTx(this.pool, tenant, async (client) => {
      const res = await client.query<{
        dead_letter_id: string;
        trigger_id: string;
        payload_json: unknown;
        error_code: string;
        error_message: string;
        created_at: Date | string;
      }>(
        "SELECT dead_letter_id, trigger_id, payload_json, error_code, error_message, created_at FROM arp_dead_letters WHERE tenant_kind=$1 AND tenant_id=$2 ORDER BY created_at, dead_letter_id LIMIT $3",
        [tenant.tenantKind, tenant.tenantId, limit],
      );
      return res.rows.map((r) => ({
        deadLetterId: r.dead_letter_id,
        tenantKind: tenant.tenantKind,
        tenantId: tenant.tenantId,
        triggerId: r.trigger_id,
        payload: r.payload_json === undefined ? null : deepClone(r.payload_json),
        error: { code: r.error_code, message: r.error_message },
        createdAt: isoOf(r.created_at),
      }));
    });
  }
}
