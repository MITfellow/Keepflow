import { describe, expect, it } from "vitest";
import { CronError, nextRunAfter, parseCron } from "./schedule.js";

/** Pure cron next-run computation (M9 schedules, UTC). */

describe("cron nextRunAfter", () => {
  it("daily 09:00 same day and next day", () => {
    expect(nextRunAfter("0 9 * * *", new Date("2026-01-01T08:00:00Z")).toISOString()).toBe("2026-01-01T09:00:00.000Z");
    expect(nextRunAfter("0 9 * * *", new Date("2026-01-01T09:00:00Z")).toISOString()).toBe("2026-01-02T09:00:00.000Z");
  });

  it("stepped minutes", () => {
    expect(nextRunAfter("*/15 * * * *", new Date("2026-06-01T10:07:30Z")).toISOString()).toBe("2026-06-01T10:15:00.000Z");
  });

  it("monthly on the 1st", () => {
    expect(nextRunAfter("0 0 1 * *", new Date("2026-01-15T12:00:00Z")).toISOString()).toBe("2026-02-01T00:00:00.000Z");
  });

  it("weekday (Monday=1): Friday → Monday", () => {
    // 2026-01-02 is a Friday; next Monday is 2026-01-05.
    expect(nextRunAfter("0 9 * * 1", new Date("2026-01-02T10:00:00Z")).toISOString()).toBe("2026-01-05T09:00:00.000Z");
  });

  it("dom/dow both restricted → OR semantics (Friday the 2nd wins over the 13th)", () => {
    // Jan 2026: Jan 2 is Friday (dow=5), the 13th is a Tuesday.
    expect(nextRunAfter("0 0 13 * 5", new Date("2026-01-01T00:00:00Z")).toISOString()).toBe("2026-01-02T00:00:00.000Z");
  });

  it("ranges and lists", () => {
    expect(nextRunAfter("0 9-17 * * 1-5", new Date("2026-01-03T10:00:00Z")).toISOString()).toBe("2026-01-05T09:00:00.000Z"); // Sat → Mon
    expect(parseCron("0,30 9 * * *").minute.has(30)).toBe(true);
  });

  it("invalid expressions throw CronError", () => {
    expect(() => parseCron("* * * *")).toThrow(CronError);
    expect(() => parseCron("0 25 * * *")).toThrow(CronError);
    expect(() => parseCron("*/0 * * * *")).toThrow(CronError);
    expect(() => parseCron("99 * * * *")).toThrow(CronError);
  });
});
