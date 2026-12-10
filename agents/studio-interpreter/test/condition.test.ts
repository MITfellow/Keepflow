/**
 * ir-cond v1 evaluator unit tests: supported grammar semantics and
 * rejection of everything outside it (calls, indexing, mutation syntax,
 * dynamic-code shaped input). No dynamic execution path exists to abuse.
 */
import { describe, expect, it } from "vitest";
import { AgentStoreError } from "@agentstore/agent";
import { IrConditionError, evaluateCondition, parseCondition } from "../src/index.js";

describe("ir-cond supported grammar", () => {
  it.each([
    ["count == 3", { count: 3 }, true],
    ["count == 3", { count: 2 }, false],
    ["count != 3", { count: 2 }, true],
    ['name == "Ada"', { name: "Ada" }, true],
    ["name == 'Ada'", { name: "Ada" }, true],
    ['name == "Ada"', { name: "Bo" }, false],
    ['user.plan == "pro"', { user: { plan: "pro" } }, true],
    ['user.plan == "pro"', { user: {} }, false],
    ["user.plan == \"pro\"", {}, false],
    ["ready", { ready: true }, true],
    ["ready", { ready: false }, false],
    ["ready", {}, false],
    ["!ready", { ready: false }, true],
    ["!!ready", { ready: true }, true],
    ["a == 1 && b == 2", { a: 1, b: 2 }, true],
    ["a == 1 && b == 2", { a: 1, b: 9 }, false],
    ["a == 1 || b == 2", { a: 9, b: 2 }, true],
    ["a == 1 || b == 2", { a: 9, b: 9 }, false],
    ["(a == 1 || b == 2) && !c", { a: 9, b: 2, c: false }, true],
    ["(a == 1 || b == 2) && !c", { a: 9, b: 2, c: true }, false],
    ["flag == true", { flag: true }, true],
    ["temp == -5", { temp: -5 }, true],
    ["pi == 3.5", { pi: 3.5 }, true],
    ["x == null", { x: null }, true],
    ["x == null", {}, false],
    ['s == "a\\"b"', { s: 'a"b' }, true],
    ["a.b.c == 1", { a: { b: { c: 1 } } }, true],
    ["a.b.c == 1", { a: { b: 7 } }, false],
    ['"count" == 3', { count: 3 }, false],
    ["count == other", { count: 3, other: 3 }, true],
  ])("evaluates %j against %j -> %s", (expr, state, expected) => {
    expect(evaluateCondition(expr as string, state as Record<string, unknown>)).toBe(expected);
  });

  it("strict equality: string \"1\" does not equal number 1", () => {
    expect(evaluateCondition('v == "1"', { v: 1 })).toBe(false);
    expect(evaluateCondition("v == 1", { v: "1" })).toBe(false);
  });

  it("parseCondition returns a typed AST for the supported subset", () => {
    const ast = parseCondition('a == 1 && !b');
    expect(ast.kind).toBe("and");
  });
});

describe("ir-cond rejects unsupported/dynamic syntax", () => {
  it.each([
    'eval("process.exit()")',
    "process.exit()",
    "a.b()",
    "foo(1) == 2",
    "x = 1",
    "x === 1",
    "x > 1",
    "x >= 1",
    "x < 1",
    "x + 1 == 2",
    "x == 1; y == 2",
    "x[0] == 1",
    "x?.y == 1",
    "__proto__ == 1",
    "a.__proto__ == 1",
    "`template` == 1",
    "",
    "   ",
    "x ==",
    "(x == 1",
    'x == "unterminated',
    "x == y == z",
    "x. == 1",
    "state.$arp == 1",
    "x == 1 ? true : false",
    "new Function('return 1')",
    "x.constructor == 1",
  ])("rejects %j with IrConditionError (invalid_argument / ir_condition)", (expr) => {
    let caught: unknown;
    try {
      evaluateCondition(expr, { x: 1, a: { b: 1 } });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(IrConditionError);
    expect(caught).toBeInstanceOf(AgentStoreError);
    const typed = caught as AgentStoreError;
    expect(typed.code).toBe("invalid_argument");
    expect(typed.subcode).toBe("ir_condition");
  });

  it("rejects over-length conditions", () => {
    const expr = `x == ${"1".repeat(1100)}`;
    expect(() => evaluateCondition(expr, {})).toThrow(IrConditionError);
  });
});
