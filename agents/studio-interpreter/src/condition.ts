/**
 * Safe IR condition evaluator ("ir-cond v1" subset).
 *
 * The Agent IR schema pins branch/loop/edge conditions as opaque strings
 * (packages/arp-spec/schemas/agent-ir.schema.json). This module implements
 * the documented subset the Studio interpreter can evaluate without ever
 * invoking dynamic code execution:
 *
 *   expr        := orExpr
 *   orExpr      := andExpr ( "||" andExpr )*
 *   andExpr     := equality ( "&&" equality )*
 *   equality    := unary ( ("==" | "!=") unary )?          // not chainable
 *   unary       := "!"* primary
 *   primary     := "(" expr ")" | operand
 *   operand     := path | literal
 *   path        := ident ( "." ident )*
 *   ident       := [A-Za-z_][A-Za-z0-9_]*
 *   literal     := string | number | "true" | "false" | "null"
 *   string      := '"' ... '"' | "'" ... "'"   (escapes: \\ \' \" \n \t \r)
 *   number      := "-"? digits ("." digits)? ([eE] [+-]? digits)?
 *
 * Semantics: paths resolve against the state record (missing -> undefined);
 * `==`/`!=` are strict (=== / !==); a bare operand or parenthesised
 * expression is truthiness-tested (undefined/null/false/0/"" are falsy).
 *
 * Everything outside this grammar is rejected with IrConditionError:
 * function calls, bracket indexing, optional chaining, arithmetic,
 * relational operators (< > <= >=), assignment, template literals,
 * `__proto__`/`constructor`/`prototype` path segments, chained equality,
 * and any other characters. There is no dynamic-code path in this module.
 */
import { InvalidArgumentError } from "@agentstore/agent";

export class IrConditionError extends InvalidArgumentError {
  readonly condition: string;

  constructor(message: string, condition: string) {
    super(message, { subcode: "ir_condition", details: { condition } });
    this.name = "IrConditionError";
    this.condition = condition;
  }
}

export type ConditionOperand =
  | { kind: "path"; segments: readonly string[] }
  | { kind: "literal"; value: string | number | boolean | null };

export type ConditionAst =
  | { kind: "cmp"; op: "==" | "!="; left: ConditionOperand; right: ConditionOperand }
  | { kind: "truthy"; operand: ConditionOperand }
  | { kind: "not"; expr: ConditionAst }
  | { kind: "group"; expr: ConditionAst }
  | { kind: "and"; left: ConditionAst; right: ConditionAst }
  | { kind: "or"; left: ConditionAst; right: ConditionAst };

type Token =
  | { type: "path"; segments: string[]; pos: number }
  | { type: "literal"; value: string | number | boolean | null; pos: number }
  | { type: "op"; value: "&&" | "||" | "==" | "!=" | "!" | "(" | ")"; pos: number };

const MAX_CONDITION_LENGTH = 1000;
const MAX_NESTING_DEPTH = 50;
const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function fail(src: string, reason: string, pos?: number): never {
  const where = pos === undefined ? "" : ` at offset ${pos}`;
  throw new IrConditionError(
    `unsupported IR condition${where}: ${reason}. Supported grammar: dotted paths, ==/!=, &&/||/!, parentheses, string/number/boolean/null literals.`,
    src,
  );
}

function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function readString(src: string, start: number): { value: string; next: number } {
  const quote = src[start] as string;
  let i = start + 1;
  let out = "";
  while (i < src.length) {
    const ch = src[i] as string;
    if (ch === quote) return { value: out, next: i + 1 };
    if (ch === "\n" || ch === "\r") fail(src, "unterminated string literal", start);
    if (ch === "\\") {
      const esc = src[i + 1];
      if (esc === undefined) fail(src, "unterminated string literal", start);
      switch (esc) {
        case "n":
          out += "\n";
          break;
        case "t":
          out += "\t";
          break;
        case "r":
          out += "\r";
          break;
        case "\\":
          out += "\\";
          break;
        case "'":
          out += "'";
          break;
        case '"':
          out += '"';
          break;
        default:
          fail(src, `unsupported string escape "\\${esc}"`, i);
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return fail(src, "unterminated string literal", start);
}

function readNumber(src: string, start: number): { value: number; next: number } {
  let i = start;
  if (src[i] === "-") i += 1;
  let sawDigit = false;
  while (i < src.length && isDigit(src[i] as string)) {
    sawDigit = true;
    i += 1;
  }
  if (!sawDigit) fail(src, "malformed number literal", start);
  if (src[i] === ".") {
    i += 1;
    let fracDigit = false;
    while (i < src.length && isDigit(src[i] as string)) {
      fracDigit = true;
      i += 1;
    }
    if (!fracDigit) fail(src, "malformed number literal", start);
  }
  if (src[i] === "e" || src[i] === "E") {
    let j = i + 1;
    if (src[j] === "+" || src[j] === "-") j += 1;
    let expDigit = false;
    while (j < src.length && isDigit(src[j] as string)) {
      expDigit = true;
      j += 1;
    }
    if (!expDigit) fail(src, "malformed number literal exponent", start);
    i = j;
  }
  const value = Number(src.slice(start, i));
  if (!Number.isFinite(value)) fail(src, "number literal is not finite", start);
  return { value, next: i };
}

function tokenize(src: string): Token[] {
  if (src.length > MAX_CONDITION_LENGTH) {
    fail(src, `condition exceeds ${MAX_CONDITION_LENGTH} characters`);
  }
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i] as string;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ type: "op", value: ch, pos: i });
      i += 1;
      continue;
    }
    if (ch === "!") {
      if (src[i + 1] === "=") {
        tokens.push({ type: "op", value: "!=", pos: i });
        i += 2;
      } else {
        tokens.push({ type: "op", value: "!", pos: i });
        i += 1;
      }
      continue;
    }
    if (ch === "&") {
      if (src[i + 1] !== "&") fail(src, 'single "&" is not supported (use "&&")', i);
      tokens.push({ type: "op", value: "&&", pos: i });
      i += 2;
      continue;
    }
    if (ch === "|") {
      if (src[i + 1] !== "|") fail(src, 'single "|" is not supported (use "||")', i);
      tokens.push({ type: "op", value: "||", pos: i });
      i += 2;
      continue;
    }
    if (ch === "=") {
      if (src[i + 1] !== "=") fail(src, 'single "=" (assignment) is not supported (use "==")', i);
      tokens.push({ type: "op", value: "==", pos: i });
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const { value, next } = readString(src, i);
      tokens.push({ type: "literal", value, pos: i });
      i = next;
      continue;
    }
    if (isDigit(ch) || (ch === "-" && isDigit(src[i + 1] ?? ""))) {
      const { value, next } = readNumber(src, i);
      tokens.push({ type: "literal", value, pos: i });
      i = next;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      const segments: string[] = [];
      for (;;) {
        const segStart = i;
        while (i < src.length && isIdentPart(src[i] as string)) i += 1;
        const segment = src.slice(segStart, i);
        if (FORBIDDEN_SEGMENTS.has(segment)) {
          fail(src, `path segment "${segment}" is forbidden`, segStart);
        }
        segments.push(segment);
        if (src[i] === ".") {
          const dotPos = i;
          const afterDot = src[i + 1];
          if (afterDot === undefined || !isIdentStart(afterDot)) {
            fail(src, 'expected an identifier after "." in a path', dotPos);
          }
          i += 1;
          continue;
        }
        break;
      }
      if (src[i] === "(") {
        fail(src, "function calls are not supported in IR conditions", i);
      }
      if (segments.length === 1) {
        const only = segments[0] as string;
        if (only === "true" || only === "false") {
          tokens.push({ type: "literal", value: only === "true", pos: start });
          continue;
        }
        if (only === "null") {
          tokens.push({ type: "literal", value: null, pos: start });
          continue;
        }
      }
      tokens.push({ type: "path", segments, pos: start });
      continue;
    }
    fail(src, `unexpected character ${JSON.stringify(ch)}`, i);
  }
  return tokens;
}

class Parser {
  private index = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly src: string,
  ) {}

  parse(): ConditionAst {
    if (this.tokens.length === 0) fail(this.src, "condition is empty");
    const ast = this.parseOr(0);
    const leftover = this.peek();
    if (leftover !== undefined) {
      fail(this.src, "unexpected trailing input in condition", leftover.pos);
    }
    return ast;
  }

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private next(): Token | undefined {
    const token = this.tokens[this.index];
    this.index += 1;
    return token;
  }

  private atOp(value: string): boolean {
    const token = this.peek();
    return token !== undefined && token.type === "op" && token.value === value;
  }

  private parseOr(depth: number): ConditionAst {
    let left = this.parseAnd(depth);
    while (this.atOp("||")) {
      this.next();
      const right = this.parseAnd(depth);
      left = { kind: "or", left, right };
    }
    return left;
  }

  private parseAnd(depth: number): ConditionAst {
    let left = this.parseEquality(depth);
    while (this.atOp("&&")) {
      this.next();
      const right = this.parseEquality(depth);
      left = { kind: "and", left, right };
    }
    return left;
  }

  private parseEquality(depth: number): ConditionAst {
    const first = this.parseUnary(depth);
    const token = this.peek();
    if (token !== undefined && token.type === "op" && (token.value === "==" || token.value === "!=")) {
      if (first.kind !== "operand") {
        fail(this.src, "comparison operands must be paths or literals (parenthesised expressions cannot be compared)", token.pos);
      }
      const op = token.value;
      this.next();
      const second = this.parseUnary(depth);
      if (second.kind !== "operand") {
        fail(this.src, "comparison operands must be paths or literals (parenthesised expressions cannot be compared)", token.pos);
      }
      const after = this.peek();
      if (after !== undefined && after.type === "op" && (after.value === "==" || after.value === "!=")) {
        fail(this.src, "chained comparisons are not supported", after.pos);
      }
      return { kind: "cmp", op, left: first.operand, right: second.operand };
    }
    return first.kind === "operand" ? { kind: "truthy", operand: first.operand } : first.ast;
  }

  private parseUnary(depth: number): { kind: "operand"; operand: ConditionOperand } | { kind: "expr"; ast: ConditionAst } {
    if (depth > MAX_NESTING_DEPTH) fail(this.src, `condition nesting exceeds ${MAX_NESTING_DEPTH}`);
    if (this.atOp("!")) {
      this.next();
      const inner = this.parseUnary(depth + 1);
      const innerAst: ConditionAst =
        inner.kind === "operand" ? { kind: "truthy", operand: inner.operand } : inner.ast;
      return { kind: "expr", ast: { kind: "not", expr: innerAst } };
    }
    return this.parsePrimary(depth);
  }

  private parsePrimary(depth: number): { kind: "operand"; operand: ConditionOperand } | { kind: "expr"; ast: ConditionAst } {
    const token = this.next();
    if (token === undefined) fail(this.src, "unexpected end of condition");
    if (token.type === "op" && token.value === "(") {
      const inner = this.parseOr(depth + 1);
      if (!this.atOp(")")) fail(this.src, 'expected ")" to close parenthesised expression', this.peek()?.pos);
      this.next();
      return { kind: "expr", ast: { kind: "group", expr: inner } };
    }
    if (token.type === "path") return { kind: "operand", operand: { kind: "path", segments: token.segments } };
    if (token.type === "literal") return { kind: "operand", operand: { kind: "literal", value: token.value } };
    return fail(this.src, "unexpected operator in condition", token.pos);
  }
}

/** Parse an IR condition string into an AST. Throws IrConditionError outside the documented grammar. */
export function parseCondition(expr: string): ConditionAst {
  return new Parser(tokenize(expr), expr).parse();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolvePath(state: Record<string, unknown>, segments: readonly string[]): unknown {
  let current: unknown = state;
  for (const segment of segments) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

function operandValue(operand: ConditionOperand, state: Record<string, unknown>): unknown {
  return operand.kind === "literal" ? operand.value : resolvePath(state, operand.segments);
}

/** Evaluate a parsed IR condition against state. Pure: reads only the given record. */
export function evaluateConditionAst(ast: ConditionAst, state: Record<string, unknown>): boolean {
  switch (ast.kind) {
    case "cmp": {
      const left = operandValue(ast.left, state);
      const right = operandValue(ast.right, state);
      return ast.op === "==" ? left === right : left !== right;
    }
    case "truthy":
      return Boolean(operandValue(ast.operand, state));
    case "not":
      return !evaluateConditionAst(ast.expr, state);
    case "group":
      return evaluateConditionAst(ast.expr, state);
    case "and":
      return evaluateConditionAst(ast.left, state) && evaluateConditionAst(ast.right, state);
    case "or":
      return evaluateConditionAst(ast.left, state) || evaluateConditionAst(ast.right, state);
  }
}

/** Parse + evaluate an IR condition string against state. Throws IrConditionError outside the documented grammar. */
export function evaluateCondition(expr: string, state: Record<string, unknown>): boolean {
  return evaluateConditionAst(parseCondition(expr), state);
}
