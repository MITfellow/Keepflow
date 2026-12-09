import type { Rule } from "eslint";
import { identifierName, memberParts } from "../ast.js";

const BARE_RNG_NAMES = new Set(["randomUUID", "getRandomValues"]);
const CRYPTO_RNG_NAMES = new Set(["randomUUID", "getRandomValues"]);

/**
 * L-ND1 (random part), 06 §8.1; deterministic replacements 04 §3.3.
 *
 * Flags `Math.random()`, `crypto.randomUUID()` / `crypto.getRandomValues()`,
 * and bare `randomUUID(...)` / `getRandomValues(...)` calls (the usual
 * shapes after `import { randomUUID } from "node:crypto"`). All randomness
 * in orchestration code must come from `ctx.random()` / `ctx.uuid()`, which
 * are keyed by `(run_id, seq)` and reproduce exactly on replay (ADR-0016).
 * Best-effort name matching (M3): aliased references
 * (`const r = Math.random`) are not traced.
 */
export const noUnrecordedRandom: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban unseeded randomness (Math.random(), crypto.randomUUID()/getRandomValues()) in orchestration code; use ctx.random()/ctx.uuid() (04 §3.3).",
    },
    schema: [],
    messages: {
      unrecordedRandom:
        "Do not use {{api}} in orchestration code: it draws from OS entropy that replay cannot reproduce. Use ctx.random() or ctx.uuid() instead.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const parts = memberParts(node.callee);
        if (parts !== null) {
          const isMathRandom =
            parts.objectName === "Math" && parts.propertyName === "random";
          const isCryptoRandom =
            parts.objectName === "crypto" &&
            parts.propertyName !== null &&
            CRYPTO_RNG_NAMES.has(parts.propertyName);
          if (isMathRandom || isCryptoRandom) {
            context.report({
              node,
              messageId: "unrecordedRandom",
              data: { api: `${parts.objectName}.${parts.propertyName}()` },
            });
          }
          return;
        }
        const name = identifierName(node.callee);
        if (name !== null && BARE_RNG_NAMES.has(name)) {
          context.report({
            node,
            messageId: "unrecordedRandom",
            data: { api: `${name}()` },
          });
        }
      },
    };
  },
};
