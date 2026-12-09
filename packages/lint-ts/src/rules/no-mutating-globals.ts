import type { Rule } from "eslint";
import type {
  AssignmentExpressionNode,
  ProgramNode,
  UpdateExpressionNode,
} from "../ast.js";

interface TopLevelMutable {
  /** The exact VariableDeclarator AST node, for scope identity checks. */
  declarator: object;
  exported: boolean;
}

interface MutableDeclarationShape {
  kind: "let" | "var";
  declarations: { id: { type: string; name?: string }; [key: string]: unknown }[];
}

/** Top-level `let`/`var` declarators (exported or module-private). */
function collectTopLevelMutables(
  program: ProgramNode,
): Map<string, TopLevelMutable> {
  const mutables = new Map<string, TopLevelMutable>();
  for (const statement of program.body) {
    let declaration: unknown = statement;
    let exported = false;
    if (statement.type === "ExportNamedDeclaration") {
      declaration = statement.declaration;
      exported = true;
    }
    if (
      typeof declaration !== "object" ||
      declaration === null ||
      !("type" in declaration) ||
      declaration.type !== "VariableDeclaration"
    ) {
      continue;
    }
    // One structural cast: ESTree's VariableDeclaration union member.
    const shape = declaration as unknown as MutableDeclarationShape;
    if (shape.kind !== "let" && shape.kind !== "var") continue;
    for (const declaratorNode of shape.declarations) {
      if (declaratorNode.id.type !== "Identifier" || declaratorNode.id.name === undefined) {
        continue;
      }
      mutables.set(declaratorNode.id.name, {
        declarator: declaratorNode,
        exported,
      });
    }
  }
  return mutables;
}

/**
 * True when `name` at `node` resolves (through ESLint's scope analysis to
 * the module scope, or — when scope information is unavailable — by name)
 * to one of the collected top-level mutable declarators. A shadowing inner
 * binding resolves first and returns false.
 */
function resolvesToTopLevelMutable(
  context: Rule.RuleContext,
  node: AssignmentExpressionNode | UpdateExpressionNode,
  name: string,
  mutables: ReadonlyMap<string, TopLevelMutable>,
): boolean {
  const target = mutables.get(name);
  if (target === undefined) return false;
  let scope: ReturnType<typeof context.sourceCode.getScope> | null =
    context.sourceCode.getScope(node);
  while (scope !== null) {
    const variable = scope.set.get(name);
    if (variable !== undefined) {
      return variable.defs.some((def) => def.node === target.declarator);
    }
    scope = scope.upper;
  }
  // No scope binding found (e.g. partial parsers): fall back to the name.
  return true;
}

function insideFunction(
  context: Rule.RuleContext,
  node: AssignmentExpressionNode | UpdateExpressionNode,
): boolean {
  return context.sourceCode
    .getAncestors(node)
    .some(
      (ancestor) =>
        ancestor.type === "FunctionDeclaration" ||
        ancestor.type === "FunctionExpression" ||
        ancestor.type === "ArrowFunctionExpression",
    );
}

/**
 * 04 §3.2 purity: orchestration must be a pure function of
 * `(initial_input, history_prefix)` — "not host process memory". A
 * module-level `let`/`var` written from inside a function is exactly such
 * hidden state: it survives across steps within one process and resets on
 * restart/replay, so behaviour diverges between attempts.
 *
 * Best-effort (M3): collects top-level `let`/`var` declarators (exported
 * or not — both are module-level mutable state; the message says which),
 * then warns on writes (`x = ...`, `x += ...`, `x++`, destructuring-free
 * assignments, `--x`) to them from inside any nested function. Reads are
 * not flagged. Writes at module top level (initialisation) are not
 * flagged. Property writes (`state.x = 1` on a top-level `const` object)
 * are not traced. Scope resolution follows ESLint scope analysis, so a
 * shadowing local `let` with the same name is not flagged.
 */
export const noMutatingGlobals: Rule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Warn when module-level let/var state is written from inside a function: hidden process-memory state breaks the replay purity contract (04 §3.2).",
    },
    schema: [],
    messages: {
      mutatingGlobal:
        "Do not write module-level {{kind}} {{name}} from inside a function: hidden process state makes orchestration impure and diverges on replay. Keep state in ctx-scoped locals, step results, or host memory instead (04 §3.2).",
    },
  },
  create(context) {
    let mutables: ReadonlyMap<string, TopLevelMutable> = new Map();
    function checkWrite(
      node: AssignmentExpressionNode | UpdateExpressionNode,
      target: AssignmentExpressionNode["left"] | UpdateExpressionNode["argument"],
    ): void {
      if (target.type !== "Identifier") return;
      const name = target.name;
      if (!mutables.has(name)) return;
      if (!insideFunction(context, node)) return;
      if (!resolvesToTopLevelMutable(context, node, name, mutables)) return;
      const info = mutables.get(name);
      context.report({
        node: target,
        messageId: "mutatingGlobal",
        data: {
          name,
          kind: info?.exported === true ? "exported variable" : "variable",
        },
      });
    }
    return {
      Program(node) {
        mutables = collectTopLevelMutables(node);
      },
      AssignmentExpression(node) {
        checkWrite(node, node.left);
      },
      UpdateExpression(node) {
        checkWrite(node, node.argument);
      },
    };
  },
};
