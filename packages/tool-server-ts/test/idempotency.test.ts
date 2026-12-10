import { describe, expect, it } from "vitest";
import { InMemoryIdempotencyStore } from "../src/index.js";

describe("InMemoryIdempotencyStore", () => {
  it("stores, returns, and expires entries by TTL (injected clock)", () => {
    let now = 1000;
    const store = new InMemoryIdempotencyStore({ ttlMs: 100, maxEntries: 10, now: () => now });
    store.set("k", { result: { v: 1 } });
    expect(store.get("k")).toEqual({ result: { v: 1 } });
    now = 1101;
    expect(store.get("k")).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("evicts oldest entries beyond the cap (LRU on get)", () => {
    let now = 0;
    const store = new InMemoryIdempotencyStore({ ttlMs: 10_000, maxEntries: 2, now: () => now });
    store.set("a", { result: "a" });
    now += 1;
    store.set("b", { result: "b" });
    now += 1;
    expect(store.get("a")).toEqual({ result: "a" }); // touch: a becomes MRU, b becomes LRU
    now += 1;
    store.set("c", { result: "c" });
    expect(store.get("b")).toBeUndefined();
    expect(store.get("a")).toEqual({ result: "a" });
    expect(store.get("c")).toEqual({ result: "c" });
    expect(store.size).toBe(2);
  });

  it("rejects invalid options", () => {
    expect(() => new InMemoryIdempotencyStore({ ttlMs: -1 })).toThrow(TypeError);
    expect(() => new InMemoryIdempotencyStore({ maxEntries: 0 })).toThrow(TypeError);
  });
});
