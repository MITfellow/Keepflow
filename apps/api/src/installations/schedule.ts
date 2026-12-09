/**
 * Cron next-run computation (M9, pure, UTC): supports standard 5-field
 * cron with wildcards, lists (1,2), ranges (1-5), and steps (every-15
 * minutes, 1-10 by 2) in minute/hour/day-of-month/month/day-of-week.
 * Day-of-week 0 and 7 = Sunday. All arithmetic in UTC (DST documented
 * as out of scope for v1; times are stored with timezone).
 */
export class CronError extends Error {
  readonly code = "cron_invalid" as const;
  constructor(message: string) {
    super(message);
    this.name = "CronError";
  }
}

function parseField(expr: string, min: number, max: number, name: string): Set<number> {
  const out = new Set<number>();
  for (const partRaw of expr.split(",")) {
    const part = partRaw.trim();
    if (!part) throw new CronError(`empty ${name} field`);
    const [rangePartRaw, stepRaw] = part.split("/");
    const rangePart = rangePartRaw ?? "";
    const step = stepRaw === undefined ? 1 : Number.parseInt(stepRaw, 10);
    if (!Number.isInteger(step) || step < 1) throw new CronError(`invalid step in ${name}`);
    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
    } else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-");
      lo = Number.parseInt(a ?? "", 10);
      hi = Number.parseInt(b ?? "", 10);
    } else {
      lo = Number.parseInt(rangePart, 10);
      hi = stepRaw === undefined ? lo : max;
    }
    if (Number.isNaN(lo) || Number.isNaN(hi) || lo < min || hi > max || lo > hi) {
      throw new CronError(`out of range ${name} field: ${part}`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export interface ParsedCron {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

export function parseCron(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new CronError("cron must have 5 fields: minute hour dom month dow");
  const [m, h, dom, mon, dow] = fields as [string, string, string, string, string];
  const dayOfWeek = parseField(dow, 0, 7, "day-of-week");
  if (dayOfWeek.has(7)) {
    dayOfWeek.delete(7);
    dayOfWeek.add(0);
  }
  return {
    minute: parseField(m, 0, 59, "minute"),
    hour: parseField(h, 0, 23, "hour"),
    dayOfMonth: parseField(dom, 1, 31, "day-of-month"),
    month: parseField(mon, 1, 12, "month"),
    dayOfWeek,
    domRestricted: dom !== "*",
    dowRestricted: dow !== "*",
  };
}

function matchesDay(p: ParsedCron, d: Date): boolean {
  const domOk = p.dayOfMonth.has(d.getUTCDate());
  const dowOk = p.dayOfWeek.has(d.getUTCDay());
  // Standard cron semantics: when both dom and dow are restricted, OR.
  if (p.domRestricted && p.dowRestricted) return domOk || dowOk;
  if (p.domRestricted) return domOk;
  if (p.dowRestricted) return dowOk;
  return true;
}

/** Next run strictly after `from` (minute-aligned, UTC), searching ≤366 days. */
export function nextRunAfter(expr: string, from: Date): Date {
  const p = parseCron(expr);
  const d = new Date(from.getTime());
  d.setUTCSeconds(0, 0);
  d.setUTCMinutes(d.getUTCMinutes() + 1);
  const limit = from.getTime() + 366 * 24 * 60 * 60 * 1000;
  while (d.getTime() <= limit) {
    if (
      p.month.has(d.getUTCMonth() + 1) &&
      matchesDay(p, d) &&
      p.hour.has(d.getUTCHours()) &&
      p.minute.has(d.getUTCMinutes())
    ) {
      return new Date(d.getTime());
    }
    d.setUTCMinutes(d.getUTCMinutes() + 1);
  }
  throw new CronError("no run found within 366 days");
}
