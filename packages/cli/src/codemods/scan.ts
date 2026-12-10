/**
 * Rough lexical scanner shared by the upgrade codemods.
 *
 * Splits source into code / string / comment tokens so identifier
 * renames never fire inside strings or comments. This is deliberately
 * NOT a parser (no new dependency, no AST): limits are documented per
 * codemod. Known rough edges:
 * - JS regex literals are not recognised; a regex containing quotes or
 *   comment markers can confuse token boundaries downstream.
 * - Template-literal `${...}` expressions and Python f-string
 *   expressions are treated as string content (identifiers inside them
 *   are not renamed / tier literals inside them are not rewritten).
 * - Python raw-string prefixes are honoured for escape purposes only
 *   when they immediately precede the quote.
 */

export type SourceLang = "ts" | "py";

export type TokenType = "code" | "string" | "comment";

export interface Token {
  type: TokenType;
  text: string;
  start: number;
  end: number;
}

export function langForPath(filePath: string): SourceLang {
  return /\.pyi?$/.test(filePath) ? "py" : "ts";
}

function isPyTriple(text: string, i: number): string | null {
  const three = text.slice(i, i + 3);
  return three === "'''" || three === '"""' ? three : null;
}

export function tokenize(text: string, lang: SourceLang): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let codeStart = 0;

  const flushCode = (until: number): void => {
    if (until > codeStart) {
      tokens.push({ type: "code", text: text.slice(codeStart, until), start: codeStart, end: until });
    }
  };
  const pushSpan = (type: TokenType, start: number, end: number): void => {
    flushCode(start);
    tokens.push({ type, text: text.slice(start, end), start, end });
    codeStart = end;
    i = end;
  };

  while (i < text.length) {
    const ch = text[i] as string;
    const next = text[i + 1] ?? "";

    // Comments.
    if (lang === "ts" && ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i);
      pushSpan("comment", i, nl === -1 ? text.length : nl);
      continue;
    }
    if (lang === "ts" && ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      pushSpan("comment", i, close === -1 ? text.length : close + 2);
      continue;
    }
    if (lang === "py" && ch === "#") {
      const nl = text.indexOf("\n", i);
      pushSpan("comment", i, nl === -1 ? text.length : nl);
      continue;
    }

    // Strings (Python triple-quoted first).
    if (lang === "py") {
      const triple = isPyTriple(text, i);
      if (triple !== null) {
        const close = text.indexOf(triple, i + 3);
        pushSpan("string", i, close === -1 ? text.length : close + 3);
        continue;
      }
    }
    if (ch === '"' || ch === "'" || (ch === "`" && lang === "ts")) {
      // Python raw prefix immediately before the quote disables escapes.
      let raw = false;
      if (lang === "py" && i > codeStart) {
        const before = text.slice(Math.max(codeStart, i - 3), i);
        raw = /(^|[^A-Za-z0-9_])[rR]$/.test(before) || /(^|[^A-Za-z0-9_])[rRbBfFuU]*[rR][rRbBfFuU]*$/.test(before);
      }
      let j = i + 1;
      let depth = 0;
      while (j < text.length) {
        const cj = text[j] as string;
        if (!raw && cj === "\\") {
          j += 2;
          continue;
        }
        if (ch === "`" && cj === "$" && text[j + 1] === "{") {
          depth += 1;
          j += 2;
          continue;
        }
        if (ch === "`" && cj === "}" && depth > 0) {
          depth -= 1;
          j += 1;
          continue;
        }
        if (cj === ch && depth === 0) {
          j += 1;
          break;
        }
        if (cj === "\n" && ch !== "`") break;
        j += 1;
      }
      pushSpan("string", i, j);
      continue;
    }

    i += 1;
  }
  flushCode(text.length);
  return tokens;
}

/** String-token inner content: { quote, content } for '...' / "..." only; null otherwise. */
export function simpleStringParts(token: Token): { quote: string; content: string } | null {
  if (token.type !== "string" || token.text.length < 2) return null;
  const q = token.text[0] as string;
  if ((q !== '"' && q !== "'" && q !== "`") || token.text[token.text.length - 1] !== q) return null;
  if (token.text.length < 2) return null;
  return { quote: q, content: token.text.slice(1, -1) };
}

export interface IdentifierHit {
  name: string;
  start: number;
  end: number;
}

export function identifiersIn(code: string): IdentifierHit[] {
  const out: IdentifierHit[] = [];
  const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    out.push({ name: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}
