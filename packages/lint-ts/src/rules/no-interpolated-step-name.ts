import type { Rule } from "eslint";
import { isDynamicStringExpression, memberParts } from "../ast.js";

/**
 * 04 §4.4 rule 6: step names are identifiers in the `step_path`, chosen by
 * the developer, "never interpolated from runtime data". A name built from
 * a template literal or `+` concatenation of runtime expressions makes the
 * path data-dependent and breaks the counter discipline replay relies on.
 *
 * Flags the first argument of `*.step(name, ...)` calls and of
 * `*.tools.call(nameOrRef, ...)` calls when it is a dynamic string
 * expression (template literal with interpolations, or non-static `+`
 * concatenation). Static literals, expression-free templates, static
 * concatenations, identifiers (refs/variables — not traced), and ref
 * objects are allowed. Best-effort (M3): a variable that secretly holds an
 * interpolated string is not followed.
 */
export const noInterpolatedStepName: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Warn when a ctx.step or tools.call name argument is interpolated from runtime data (template literal/concatenation); step names must be static (04 §4.4).",
    },
    schema: [],
    messages: {
      interpolatedName:
        "Step/tool names must be static strings, not interpolated from runtime data: the name becomes part of the step_path replay matching depends on. Use a fixed name (04 §4.4).",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const parts = memberParts(node.callee);
        if (parts === null) return;
        const isStepCall = parts.propertyName === "step";
        const isToolsCall =
          parts.propertyName === "call" &&
          node.callee.type === "MemberExpression" &&
          node.callee.object.type === "MemberExpression" &&
          node.callee.object.property.type === "Identifier" &&
          node.callee.object.property.name === "tools";
        if (!isStepCall && !isToolsCall) return;
        const nameArg = node.arguments[0];
        if (nameArg !== undefined && isDynamicStringExpression(nameArg)) {
          context.report({ node: nameArg, messageId: "interpolatedName" });
        }
      },
    };
  },
};
