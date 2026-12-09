import type { Rule } from "eslint";
import { identifierName, staticStringValue } from "../ast.js";

/**
 * L-EVAL + L-DYN (dynamic-import part), 06 §8.1.
 *
 * Flags bare `eval(...)`, the `Function` constructor (call or `new`), and
 * dynamic `import(expr)` whose specifier is not a static string — a
 * non-literal specifier loads code the publish gate cannot pin or review.
 * A literal `import("./pinned.js")` is allowed here (other rules police
 * specific targets, e.g. `node:fs` under no-direct-fs). Best-effort (M3):
 * indirect eval (`const e = eval`, `globalThis.eval`) is not traced;
 * linters are advisory and the sandbox/kernel remain the enforcers (06 §8).
 */
export const noEval: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban dynamic code evaluation (eval, Function constructor) and dynamic import() with a non-literal specifier in agent code (06 §8.1, L-EVAL/L-DYN).",
    },
    schema: [],
    messages: {
      evalCall:
        "Do not use {{api}} in agent code: dynamic evaluation runs code the publish gate cannot pin or review. Move the logic into ordinary typed code instead.",
      functionConstructor:
        "Do not use {{api}} in agent code: dynamic evaluation runs code the publish gate cannot pin or review. Move the logic into ordinary typed code instead.",
      dynamicImport:
        "Do not use dynamic import() with a non-literal specifier in agent code: the loaded module must be pinned and reviewable. Use a static import instead.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = identifierName(node.callee);
        if (name === "eval") {
          context.report({
            node,
            messageId: "evalCall",
            data: { api: "eval()" },
          });
        } else if (name === "Function") {
          context.report({
            node,
            messageId: "functionConstructor",
            data: { api: "Function()" },
          });
        }
      },
      NewExpression(node) {
        if (identifierName(node.callee) === "Function") {
          context.report({
            node,
            messageId: "functionConstructor",
            data: { api: "new Function()" },
          });
        }
      },
      ImportExpression(node) {
        if (staticStringValue(node.source) === null) {
          context.report({ node, messageId: "dynamicImport" });
        }
      },
    };
  },
};
