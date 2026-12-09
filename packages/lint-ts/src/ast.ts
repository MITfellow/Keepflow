/**
 * Minimal AST helpers shared by the AgentStore lint rules.
 *
 * Node types are derived from ESLint's own `Rule.NodeListener` signatures so
 * this package needs no direct dependency on `@types/estree`: visitor nodes
 * are contextually typed by the listener they appear in, and sub-nodes
 * (callee, arguments, member object/property) are typed off those.
 */
import type { Rule } from "eslint";

type NodeParam<K extends keyof Rule.NodeListener> = Parameters<
  NonNullable<Rule.NodeListener[K]>
>[0];

export type CallExpressionNode = NodeParam<"CallExpression">;
export type NewExpressionNode = NodeParam<"NewExpression">;
export type MemberExpressionNode = NodeParam<"MemberExpression">;
export type ImportDeclarationNode = NodeParam<"ImportDeclaration">;
export type ImportExpressionNode = NodeParam<"ImportExpression">;
export type ProgramNode = NodeParam<"Program">;
export type AssignmentExpressionNode = NodeParam<"AssignmentExpression">;
export type UpdateExpressionNode = NodeParam<"UpdateExpression">;

/** Any node that can appear as a callee or a call argument. */
export type AnyExpressionNode =
  | CallExpressionNode["callee"]
  | CallExpressionNode["arguments"][number]
  // Binary-expression operands / member objects can also be private
  // identifiers (`a.#b` shapes) in the ESTree types ESLint ships.
  | NodeParam<"MemberExpression">["object"]
  | NodeParam<"MemberExpression">["property"];

/** Member expression as a sub-node (no ESLint `parent` extension). */
export type MemberExpressionSubNode = Extract<
  AnyExpressionNode,
  { type: "MemberExpression" }
>;

/** Object-literal property value (expression or destructuring pattern). */
export type PropertyValueNode = Extract<
  Extract<AnyExpressionNode, { type: "ObjectExpression" }>["properties"][number],
  { type: "Property" }
>["value"];

export interface MemberParts {
  /** Identifier name of the member object (`ctx` in `ctx.step`), or null. */
  objectName: string | null;
  /** Static property name (`step` in `ctx.step`), resolved through computed literals. */
  propertyName: string | null;
}

/** Identifier name of a node, or null when it is not a bare identifier. */
export function identifierName(
  node: { type: string } | undefined,
): string | null {
  if (node === undefined || node.type !== "Identifier") return null;
  const name = (node as unknown as { name?: unknown }).name;
  return typeof name === "string" ? name : null;
}

/**
 * Static property name of a member expression: `obj.prop`, `obj["prop"]`.
 * Returns null for computed runtime keys (`obj[key]`), which lint rules
 * treat as unknown (best-effort name matching, documented per rule).
 */
function staticPropertyName(node: MemberExpressionSubNode): string | null {
  const { property, computed } = node;
  if (property.type === "Identifier") {
    return computed ? null : property.name;
  }
  if (property.type === "Literal" && typeof property.value === "string") {
    return property.value;
  }
  return null;
}

/** Decompose `object.property` callees; null when `node` is not a member expression. */
export function memberParts(
  node: AnyExpressionNode | undefined,
): MemberParts | null {
  if (node === undefined || node.type !== "MemberExpression") return null;
  return {
    objectName: identifierName(node.object),
    propertyName: staticPropertyName(node),
  };
}

/**
 * The statically-known string value of an expression, or null when the value
 * depends on runtime data. Handles string literals, expression-free
 * template literals, and `+` concatenations of static strings.
 */
export function staticStringValue(
  node: AnyExpressionNode | undefined,
): string | null {
  if (node === undefined) return null;
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" ? node.value : null;
    case "TemplateLiteral": {
      if (node.expressions.length !== 0) return null;
      const quasi = node.quasis[0];
      if (quasi === undefined) return null;
      return quasi.value.cooked ?? null;
    }
    case "BinaryExpression": {
      if (node.operator !== "+") return null;
      const left = staticStringValue(node.left);
      const right = staticStringValue(node.right);
      return left !== null && right !== null ? left + right : null;
    }
    default:
      return null;
  }
}

/**
 * True when a name-position expression is built from runtime data: a
 * template literal with interpolations, or a `+` concatenation that is not
 * fully static (04 §4.4 rule 6: step names must be static).
 */
export function isDynamicStringExpression(
  node: AnyExpressionNode | undefined,
): boolean {
  if (node === undefined) return false;
  if (node.type === "TemplateLiteral") return node.expressions.length > 0;
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return staticStringValue(node) === null;
  }
  return false;
}

/**
 * Value node of a named property in an object-literal expression, or null
 * when the expression is not an object literal or lacks the property.
 * Only literal option objects are visible to rules; a variable holding the
 * options object is out of scope for the best-effort analysis.
 */
export function objectPropertyValue(
  node: AnyExpressionNode | PropertyValueNode | undefined,
  propertyName: string,
): PropertyValueNode | null {
  if (node === undefined || node.type !== "ObjectExpression") return null;
  for (const property of node.properties) {
    if (property.type !== "Property") continue;
    const key = property.key;
    const name =
      key.type === "Identifier"
        ? key.name
        : key.type === "Literal" && typeof key.value === "string"
          ? key.value
          : null;
    if (name === propertyName) return property.value;
  }
  return null;
}

/** A walked AST node: any object carrying a string `type` discriminant. */
export type WalkedNode = Record<string, unknown> & { type: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Depth-first walk of an AST subtree (including `root`). The `parent`
 * back-reference ESLint attaches is skipped so the walk terminates.
 * Best-effort: this is name/shape matching over the ESTree tree, not
 * scope- or type-aware analysis.
 */
export function walkSubtree(
  root: unknown,
  visit: (node: WalkedNode) => void,
): void {
  const seen = new Set<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!isRecord(current) || seen.has(current)) continue;
    seen.add(current);
    if (typeof current["type"] === "string") {
      visit(current as WalkedNode);
    }
    for (const [key, value] of Object.entries(current)) {
      if (key === "parent") continue;
      if (Array.isArray(value)) {
        for (const item of value) stack.push(item);
      } else {
        stack.push(value);
      }
    }
  }
}

/** Field of a walked node as a nested record, or null when absent/not an object. */
export function childRecord(
  node: WalkedNode,
  key: string,
): WalkedNode | null {
  const value = node[key];
  // Walked children are real ESTree nodes; the cast restores the `type`
  // discriminant the runtime check in walkSubtree already guarantees
  // for visited nodes (untyped leaves simply never match a rule check).
  return isRecord(value) ? (value as WalkedNode) : null;
}

/** Field of a walked node as an array of records, or null when not an array. */
export function childArray(
  node: WalkedNode,
  key: string,
): WalkedNode[] | null {
  const value = node[key];
  if (!Array.isArray(value)) return null;
  return value.filter(isRecord) as WalkedNode[];
}
