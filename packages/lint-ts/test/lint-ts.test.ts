import { RuleTester } from "eslint";
import type { Rule } from "eslint";
import { describe, expect, it } from "vitest";
import plugin, { RULES, configs } from "../src/index.js";

// RuleTester drives ESLint's Linter through describe/it; wire vitest's.
RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({
  languageOptions: { ecmaVersion: 2022, sourceType: "module" },
});

interface InvalidCase {
  code: string;
  messageId: string;
}

function runCases(
  ruleName: keyof typeof RULES,
  valid: string[],
  invalid: InvalidCase[],
): void {
  const rule: Rule.RuleModule = RULES[ruleName];
  tester.run(`agentstore/${ruleName}`, rule, {
    valid,
    invalid: invalid.map(({ code, messageId }) => ({
      code,
      errors: [{ messageId }],
    })),
  });
}

describe("agentstore/no-unrecorded-time", () => {
  runCases(
    "no-unrecorded-time",
    [
      "async function run(ctx) { return ctx.now(); }",
      "const epoch = new Date(0); const t = new Date(ctx.now());",
      "const parsed = Date.parse('2026-12-09T00:00:00Z');",
    ],
    [
      { code: "const t = Date.now();", messageId: "dateNow" },
      { code: "const t = new Date();", messageId: "newDateNoArg" },
      {
        code: "async function run() { return performance.now(); }",
        messageId: "performanceNow",
      },
      { code: "const t = Date();", messageId: "dateCall" },
    ],
  );
});

describe("agentstore/no-unrecorded-random", () => {
  runCases(
    "no-unrecorded-random",
    [
      "async function run(ctx) { return ctx.random() + ctx.uuid(); }",
      "const seeded = Math.floor(ctx.random() * 10);",
    ],
    [
      { code: "const r = Math.random();", messageId: "unrecordedRandom" },
      { code: "const id = crypto.randomUUID();", messageId: "unrecordedRandom" },
      {
        code: "const buf = crypto.getRandomValues(new Uint8Array(4));",
        messageId: "unrecordedRandom",
      },
      {
        code: "import { randomUUID } from 'node:crypto'; const id = randomUUID();",
        messageId: "unrecordedRandom",
      },
    ],
  );
});

describe("agentstore/no-direct-network", () => {
  runCases(
    "no-direct-network",
    [
      "async function run(ctx) { return ctx.tools.call(ref, {}); }",
      "async function run(ctx) { return ctx.model.generate({}); }",
      "const tool = fetchTool('/local');",
    ],
    [
      {
        code: "async function run() { return fetch('https://example.com'); }",
        messageId: "directNetwork",
      },
      {
        code: "import http from 'node:http'; http.request('https://example.com');",
        messageId: "directNetwork",
      },
      {
        code: "const socket = new WebSocket('wss://example.com');",
        messageId: "directNetwork",
      },
      {
        code: "const xhr = new XMLHttpRequest();",
        messageId: "directNetwork",
      },
    ],
  );
});

describe("agentstore/no-direct-fs", () => {
  runCases(
    "no-direct-fs",
    [
      "import { helper } from './helper.js';",
      "const loaded = require('./local.json');",
      "async function run(ctx) { return ctx.memory.get('k'); }",
    ],
    [
      {
        code: "import fs from 'node:fs';",
        messageId: "directFs",
      },
      {
        code: "import { readFile } from 'fs/promises';",
        messageId: "directFs",
      },
      {
        code: "const fs = require('node:fs');",
        messageId: "directFs",
      },
      {
        code: "async function run() { return import('node:fs/promises'); }",
        messageId: "directFs",
      },
    ],
  );
});

describe("agentstore/no-eval", () => {
  runCases(
    "no-eval",
    [
      "async function run() { return import('./pinned.js'); }",
      "const value = computeAnswer();",
    ],
    [
      { code: "const value = eval(input);", messageId: "evalCall" },
      {
        code: "const fn = new Function('return 1');",
        messageId: "functionConstructor",
      },
      {
        code: "async function run(name) { return import(name); }",
        messageId: "dynamicImport",
      },
      {
        code: "async function run() { return import(`./${name}.js`); }",
        messageId: "dynamicImport",
      },
    ],
  );
});

describe("agentstore/no-nonidempotent-in-retry", () => {
  const sendDecl =
    "const SendMail = defineToolRef({ name: 'mail.send', idempotency: 'non_idempotent', input: {}, output: {} });";
  const listDecl =
    "const ListEvents = defineToolRef({ name: 'calendar.list', idempotency: 'idempotent', input: {}, output: {} });";
  runCases(
    "no-nonidempotent-in-retry",
    [
      // Non-idempotent call in a step WITHOUT retry options.
      `${sendDecl} async function run(ctx) { return ctx.step('send', () => ctx.tools.call(SendMail, {})); }`,
      // Idempotent ref inside a retried step.
      `${listDecl} async function run(ctx) { return ctx.step('fetch', () => ctx.tools.call(ListEvents, {}), { retry: { maxAttempts: 3 } }); }`,
      // Non-idempotent call with retry.maxAttempts: 1 (no repeat possible).
      `${sendDecl} async function run(ctx) { return ctx.step('send', () => ctx.tools.call(SendMail, {}), { retry: { maxAttempts: 1 } }); }`,
    ],
    [
      {
        code: `${sendDecl} async function run(ctx) { return ctx.step('send', () => ctx.tools.call(SendMail, {}), { retry: { maxAttempts: 3 } }); }`,
        messageId: "nonidempotentInRetry",
      },
      {
        // Block-bodied callback + retry without maxAttempts literal.
        code: `${sendDecl} async function run(ctx) { return ctx.step('send', async () => { await ctx.tools.call(SendMail, {}); }, { retry: {} }); }`,
        messageId: "nonidempotentInRetry",
      },
    ],
  );
});

describe("agentstore/no-interpolated-step-name", () => {
  runCases(
    "no-interpolated-step-name",
    [
      "async function run(ctx) { return ctx.step('fetch', () => {}); }",
      "async function run(ctx) { return ctx.tools.call(SendMail, {}); }",
      "async function run(ctx) { return ctx.step(`fetch`, () => {}); }",
      "async function run(ctx) { return ctx.step('fet' + 'ch', () => {}); }",
      "async function run(ctx, name) { return ctx.step(name, () => {}); }",
    ],
    [
      {
        code: "async function run(ctx, id) { return ctx.step(`fetch-${id}`, () => {}); }",
        messageId: "interpolatedName",
      },
      {
        code: "async function run(ctx, prefix) { return ctx.step(prefix + '-fetch', () => {}); }",
        messageId: "interpolatedName",
      },
      {
        code: "async function run(ctx, name) { return ctx.tools.call('mail.' + name, {}); }",
        messageId: "interpolatedName",
      },
    ],
  );
});

describe("agentstore/no-mutating-globals", () => {
  runCases(
    "no-mutating-globals",
    [
      "const CONFIG = { retries: 1 }; async function run() { return CONFIG.retries; }",
      "let counter = 0; counter = 1;",
      "let count = 0; async function run() { let count = 1; count = 2; return count; }",
      "async function run() { let local = 0; local += 1; return local; }",
    ],
    [
      {
        code: "let counter = 0; async function run() { counter += 1; return counter; }",
        messageId: "mutatingGlobal",
      },
      {
        code: "let lastSeen = null; async function run(ctx) { lastSeen = ctx.now(); }",
        messageId: "mutatingGlobal",
      },
      {
        code: "export let calls = 0; async function handler() { calls++; }",
        messageId: "mutatingGlobal",
      },
    ],
  );
});

describe("registry and recommended config", () => {
  it("registers exactly the eight catalog rules", () => {
    expect(Object.keys(RULES).sort()).toEqual(
      [
        "no-direct-fs",
        "no-direct-network",
        "no-eval",
        "no-interpolated-step-name",
        "no-mutating-globals",
        "no-nonidempotent-in-retry",
        "no-unrecorded-random",
        "no-unrecorded-time",
      ].sort(),
    );
  });

  it("every rule carries schema, messages, docs and a create()", () => {
    for (const [name, rule] of Object.entries(RULES)) {
      const meta = rule.meta;
      if (meta === undefined) throw new Error(`rule ${name} has no meta`);
      expect(Array.isArray(meta.schema), name).toBe(true);
      expect(meta.schema).toHaveLength(0);
      const messages = meta.messages ?? {};
      expect(Object.keys(messages).length, name).toBeGreaterThan(0);
      for (const text of Object.values(messages)) {
        expect(typeof text, name).toBe("string");
        expect((text as string).length, name).toBeGreaterThan(0);
      }
      expect(meta.docs?.description, name).toBeTruthy();
      expect(meta.type, name).toBeTruthy();
      expect(typeof rule.create, name).toBe("function");
    }
  });

  it("recommended config registers the plugin as agentstore with catalog severities", () => {
    const recommended = configs.recommended;
    expect(recommended.plugins.agentstore).toBe(plugin);
    expect(Object.keys(recommended.plugins.agentstore.rules).sort()).toEqual(
      Object.keys(RULES).sort(),
    );
    expect(recommended.rules).toEqual({
      "agentstore/no-unrecorded-time": "error",
      "agentstore/no-unrecorded-random": "error",
      "agentstore/no-direct-network": "error",
      "agentstore/no-direct-fs": "error",
      "agentstore/no-eval": "error",
      "agentstore/no-nonidempotent-in-retry": "warn",
      "agentstore/no-interpolated-step-name": "warn",
      "agentstore/no-mutating-globals": "warn",
    });
  });

  it("default export is the plugin", () => {
    expect(plugin.rules).toBe(RULES);
    expect(configs.recommended.rules["agentstore/no-eval"]).toBe("error");
  });
});
