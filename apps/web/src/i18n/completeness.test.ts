import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Localization completeness (M12): English is the sole shipped locale
 * (owner decision D-F6 superseded Hindi). Every key in en.json must
 * have a non-empty string value; the dictionary must be substantial.
 */
function flatten(obj: Record<string, unknown>, prefix = ""): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object") out.push(...flatten(v as Record<string, unknown>, key));
    else out.push([key, v]);
  }
  return out;
}

describe("i18n (en-only) completeness", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const en = JSON.parse(readFileSync(resolve(here, "../messages/en.json"), "utf8")) as Record<string, unknown>;
  const flat = flatten(en);

  it("en.json is present with >150 keys", () => {
    expect(flat.length).toBeGreaterThan(150);
  });

  it("every value is a non-empty string/number/boolean leaf", () => {
    for (const [key, value] of flat) {
      if (typeof value === "string" && value.trim().length === 0) {
        throw new Error(`empty i18n value at ${key}`);
      }
      expect(["string", "number", "boolean"], key).toContain(typeof value);
    }
  });

  it("no duplicate flattened keys (prefix collisions would shadow copy)", () => {
    const keys = flat.map(([k]) => k);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
