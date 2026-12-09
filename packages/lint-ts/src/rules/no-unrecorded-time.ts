import type { Rule } from "eslint";
import { identifierName, memberParts } from "../ast.js";

/**
 * L-ND1 (time part), 06 §8.1; determinism contract 04 §3.3.
 *
 * Orchestration code must read history-anchored time through `ctx.now()`,
 * never the host wall clock: an unrecorded clock read makes replay diverge
 * (04 §3.5). Best-effort name matching over the ESTree tree — `Date.now()`,
 * `performance.now()`, and no-argument `new Date()` / `Date()` calls are
 * flagged wherever they appear (M3: the recommended config applies the rule
 * to every linted file; scope it with `files` globs in the consumer config
 * to exempt tool-server wrappers, where 06 L-ND1 allows ambient APIs).
 * `new Date(value)` with an explicit argument is deterministic given its
 * argument and is not flagged.
 */
export const noUnrecordedTime: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban unrecorded wall-clock reads (Date.now(), no-arg new Date(), performance.now()) in orchestration code; use ctx.now() (04 §3.3).",
    },
    schema: [],
    messages: {
      dateNow:
        "Do not use {{api}} in orchestration code: it reads the unrecorded host clock and breaks replay determinism. Use ctx.now() instead.",
      newDateNoArg:
        "Do not use {{api}} in orchestration code: it reads the unrecorded host clock and breaks replay determinism. Use ctx.now() instead.",
      performanceNow:
        "Do not use {{api}} in orchestration code: it reads the unrecorded host clock and breaks replay determinism. Use ctx.now() instead.",
      dateCall:
        "Do not use {{api}} in orchestration code: it reads the unrecorded host clock and breaks replay determinism. Use ctx.now() instead.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const parts = memberParts(node.callee);
        if (parts !== null) {
          if (parts.objectName === "Date" && parts.propertyName === "now") {
            context.report({
              node,
              messageId: "dateNow",
              data: { api: "Date.now()" },
            });
          } else if (
            parts.objectName === "performance" &&
            parts.propertyName === "now"
          ) {
            context.report({
              node,
              messageId: "performanceNow",
              data: { api: "performance.now()" },
            });
          }
          return;
        }
        if (identifierName(node.callee) === "Date") {
          context.report({
            node,
            messageId: "dateCall",
            data: { api: "Date()" },
          });
        }
      },
      NewExpression(node) {
        if (
          identifierName(node.callee) === "Date" &&
          node.arguments.length === 0
        ) {
          context.report({
            node,
            messageId: "newDateNoArg",
            data: { api: "new Date()" },
          });
        }
      },
    };
  },
};
