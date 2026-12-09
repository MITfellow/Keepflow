import type { Rule } from "eslint";
import {
  childArray,
  childRecord,
  memberParts,
  objectPropertyValue,
  walkSubtree,
  type CallExpressionNode,
  type PropertyValueNode,
  type WalkedNode,
} from "../ast.js";

/** String field of a walked node, or null. */
function stringField(node: WalkedNode, key: string): string | null {
  const value = node[key];
  return typeof value === "string" ? value : null;
}

/** Callee of a walked call node is `defineToolRef` (bare or member form). */
function isDefineToolRefCallee(callee: WalkedNode): boolean {
  if (callee["type"] === "Identifier") {
    return stringField(callee, "name") === "defineToolRef";
  }
  if (callee["type"] !== "MemberExpression") return false;
  const property = childRecord(callee, "property");
  return (
    property !== null &&
    property["type"] === "Identifier" &&
    property["name"] === "defineToolRef"
  );
}

/** Object literal declares `idempotency: "non_idempotent"`. */
function declaresNonIdempotent(arg: WalkedNode): boolean {
  if (arg["type"] !== "ObjectExpression") return false;
  const properties = childArray(arg, "properties");
  if (properties === null) return false;
  for (const property of properties) {
    if (property["type"] !== "Property") continue;
    const key = childRecord(property, "key");
    const keyName =
      key !== null && key["type"] === "Identifier"
        ? key["name"]
        : key !== null && key["type"] === "Literal"
          ? key["value"]
          : null;
    if (keyName !== "idempotency") continue;
    const value = childRecord(property, "value");
    return (
      value !== null &&
      value["type"] === "Literal" &&
      value["value"] === "non_idempotent"
    );
  }
  return false;
}

/**
 * Collect refs declared `non_idempotent` via `defineToolRef` anywhere in
 * the file (simple name tracking, M3): `const Send = defineToolRef({...})`.
 * Refs declared with `idempotency: someConst`, imported refs, and refs
 * built by codegen in another module are invisible to this pass.
 */
function collectNonIdempotentRefs(program: unknown): Set<string> {
  const refs = new Set<string>();
  walkSubtree(program, (node) => {
    if (node["type"] !== "VariableDeclarator") return;
    const id = childRecord(node, "id");
    const init = childRecord(node, "init");
    if (
      id === null ||
      init === null ||
      id["type"] !== "Identifier" ||
      typeof id["name"] !== "string" ||
      init["type"] !== "CallExpression"
    ) {
      return;
    }
    const callee = childRecord(init, "callee");
    const args = childArray(init, "arguments");
    const firstArg = args?.[0];
    if (
      callee !== null &&
      firstArg !== undefined &&
      isDefineToolRefCallee(callee) &&
      declaresNonIdempotent(firstArg)
    ) {
      refs.add(id["name"]);
    }
  });
  return refs;
}

/**
 * Retry options of a `retry` property: an object literal with a numeric
 * `maxAttempts <= 1` retries nothing and is safe; every other shape
 * (missing/non-literal `maxAttempts`, variable options) is treated as
 * "may retry" — when in doubt, warn.
 */
function retryMayRepeat(retry: PropertyValueNode): boolean {
  if (retry.type !== "ObjectExpression") return true;
  const maxAttempts = objectPropertyValue(retry, "maxAttempts");
  if (
    maxAttempts !== null &&
    maxAttempts.type === "Literal" &&
    typeof maxAttempts.value === "number" &&
    maxAttempts.value <= 1
  ) {
    return false;
  }
  return true;
}

/** Walked node is a `*.tools.call(Ref, ...)` call for a tracked ref. */
function isTrackedToolsCall(
  node: WalkedNode,
  refs: ReadonlySet<string>,
): string | null {
  if (node["type"] !== "CallExpression") return null;
  const callee = childRecord(node, "callee");
  if (callee === null || callee["type"] !== "MemberExpression") return null;
  const property = childRecord(callee, "property");
  if (
    property === null ||
    property["type"] !== "Identifier" ||
    property["name"] !== "call"
  ) {
    return null;
  }
  const object = childRecord(callee, "object");
  if (object === null || object["type"] !== "MemberExpression") return null;
  const objectProperty = childRecord(object, "property");
  if (
    objectProperty === null ||
    objectProperty["type"] !== "Identifier" ||
    objectProperty["name"] !== "tools"
  ) {
    return null;
  }
  const args = childArray(node, "arguments");
  const firstArg = args?.[0];
  if (
    firstArg === undefined ||
    firstArg["type"] !== "Identifier" ||
    typeof firstArg["name"] !== "string" ||
    !refs.has(firstArg["name"])
  ) {
    return null;
  }
  return firstArg["name"];
}

/**
 * L-IDEM, 06 §8.1 (05 §3.2 `TOOL-RETRY-NONIDEMPOTENT`): a step retry
 * re-sends the tool effect on every attempt, which is exactly what a
 * `non_idempotent` tool forbids (05 §3.2 tier table: auto-retry forbidden).
 *
 * Detection (best-effort AST, M3): `defineToolRef`d refs declared
 * `non_idempotent` in the same file (simple name tracking) called via
 * `*.tools.call(...)` inside the callback of a `*.step(name, fn, opts)`
 * call whose literal options object carries a `retry` property that may
 * repeat (`maxAttempts` absent, non-literal, or > 1). Calls factored into
 * helper functions outside the callback, refs declared in other modules,
 * and options held in variables are not seen.
 */
export const noNonidempotentInRetry: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Warn when a non_idempotent tool call (defineToolRef in the same file) sits inside a ctx.step with retry options: retries would re-send the effect (05 §3.2, L-IDEM).",
    },
    schema: [],
    messages: {
      nonidempotentInRetry:
        "Tool {{ref}} is declared non_idempotent but is called inside a step with retry options: a retry would send the effect again. Remove the retry, or move the call out of the retried step (05 §3.2).",
    },
  },
  create(context) {
    const reported = new Set<object>();
    let nonIdempotentRefs: ReadonlySet<string> = new Set<string>();
    return {
      Program(node) {
        nonIdempotentRefs = collectNonIdempotentRefs(node);
      },
      CallExpression(node: CallExpressionNode) {
        if (nonIdempotentRefs.size === 0) return;
        const parts = memberParts(node.callee);
        if (parts === null || parts.propertyName !== "step") return;
        const retry = objectPropertyValue(node.arguments[2], "retry");
        if (retry === null || !retryMayRepeat(retry)) return;
        const callback = node.arguments[1];
        if (callback === undefined) return;
        walkSubtree(callback, (candidate) => {
          const ref = isTrackedToolsCall(candidate, nonIdempotentRefs);
          if (ref === null || reported.has(candidate)) return;
          reported.add(candidate);
          context.report({
            // walkSubtree yields real AST nodes; the cast restores the
            // ESTree node type ESLint's report descriptor expects.
            node: candidate as unknown as CallExpressionNode,
            messageId: "nonidempotentInRetry",
            data: { ref },
          });
        });
      },
    };
  },
};
