import { describe, expect, it } from "vitest";
import { assertSeedAllowed } from "./seed.js";

/**
 * Launch guard for `pnpm db:seed` (CLI entry in seed.ts): production
 * refuses the demo catalog unless ALLOW_DEMO_SEED=1 explicitly opts
 * in. Pure predicate — no database involved, so this suite runs even
 * when DATABASE_URL is unset.
 */
describe("assertSeedAllowed", () => {
  it("refuses production without the explicit opt-in flag", () => {
    expect(() => assertSeedAllowed({ NODE_ENV: "production" })).toThrow(/production/);
    expect(() => assertSeedAllowed({ NODE_ENV: "production", ALLOW_DEMO_SEED: "0" })).toThrow(
      /ALLOW_DEMO_SEED=1/,
    );
    expect(() => assertSeedAllowed({ NODE_ENV: "production", ALLOW_DEMO_SEED: "yes" })).toThrow(
      /ALLOW_DEMO_SEED=1/,
    );
  });

  it("allows production only with ALLOW_DEMO_SEED=1", () => {
    expect(() =>
      assertSeedAllowed({ NODE_ENV: "production", ALLOW_DEMO_SEED: "1" }),
    ).not.toThrow();
  });

  it("allows non-production environments without the flag", () => {
    expect(() => assertSeedAllowed({ NODE_ENV: "development" })).not.toThrow();
    expect(() => assertSeedAllowed({ NODE_ENV: "test" })).not.toThrow();
    expect(() => assertSeedAllowed({})).not.toThrow();
  });
});
