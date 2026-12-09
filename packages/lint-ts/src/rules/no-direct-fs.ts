import type { Rule } from "eslint";
import { identifierName, staticStringValue } from "../ast.js";

const FS_SOURCES = new Set([
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
]);

/**
 * L-FS, 06 §8.1 (severity raised to error by the M3 tasking, which overrides
 * 06's warning for writes; reads of the host filesystem in agent code are
 * equally outside the zero-ambient-authority model, 06 §3.1).
 *
 * Flags `node:fs`/`fs` (and promises variants) reached by static import,
 * `require("fs")`, or literal dynamic `import("node:fs")`. Durable state
 * belongs in host-mediated memory/artifacts; the sandbox `/tmp` is
 * non-durable and wiped between attempts (06 §3.1). Best-effort (M3):
 * variable/indirect requires (`require(someName)`) are not resolved.
 */
export const noDirectFs: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban direct filesystem imports (node:fs/fs, require, literal dynamic import) in agent code; use host-mediated memory/artifacts instead (06 §3.1, L-FS).",
    },
    schema: [],
    messages: {
      directFs:
        "Do not import {{api}} in agent code: the sandbox filesystem is not host-mediated state and does not survive the attempt. Use host memory/artifacts via ctx instead.",
    },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        const source = staticStringValue(node.source);
        if (source !== null && FS_SOURCES.has(source)) {
          context.report({
            node: node.source,
            messageId: "directFs",
            data: { api: source },
          });
        }
      },
      ImportExpression(node) {
        const source = staticStringValue(node.source);
        if (source !== null && FS_SOURCES.has(source)) {
          context.report({
            node,
            messageId: "directFs",
            data: { api: `import("${source}")` },
          });
        }
      },
      CallExpression(node) {
        if (identifierName(node.callee) !== "require") return;
        const source = staticStringValue(node.arguments[0]);
        if (source !== null && FS_SOURCES.has(source)) {
          context.report({
            node,
            messageId: "directFs",
            data: { api: `require("${source}")` },
          });
        }
      },
    };
  },
};
