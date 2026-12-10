/**
 * Codemod `tier-alias-canonicalize` (SDK M7).
 *
 * Canonicalises model-tier alias string literals in tier positions:
 *   tier: "fast"       -> tier: "fast-small"
 *   tier: "reasoning"  -> tier: "deep-reasoning"
 * (App.C canonical mapping, packages/sdk-ts/src/context.ts
 * `canonicalTier`; PYTHON: agentstore_agent.context.TIER_ALIASES.)
 *
 * `tiers: ["fast", ...]` array literals are canonicalised the same way.
 * Quote style is preserved; only the literal contents change. String
 * literals anywhere else (prompts, messages, values assigned to other
 * keys, contents of comments) are untouched, as are template literals
 * containing expressions.
 *
 * Limits (documented, deliberate): token-scanner based, not an AST.
 * Recognised forms are `tier`/`tiers` followed by `:` (TS/JS objects,
 * types) or `=` (Python kwargs / assignments), then a '...'/"..."/
 * `...` literal (tier) or `[ ... ]` of literals (tiers). Dereferenced
 * or computed tier values are left for manual migration. Idempotent:
 * canonical names are not aliases, so re-running is a no-op.
 */
import { identifiersIn, langForPath, simpleStringParts, tokenize, type Token } from "./scan.js";
import type { Codemod } from "./types.js";

const ALIASES: Record<string, string> = {
  fast: "fast-small",
  reasoning: "deep-reasoning",
};

function canonicalString(token: Token): string | null {
  const parts = simpleStringParts(token);
  if (parts === null) return null;
  const repl = ALIASES[parts.content];
  return repl === undefined ? null : `${parts.quote}${repl}${parts.quote}`;
}

interface Cursor {
  tokenIndex: number;
  offset: number;
}

/** Advance past whitespace in code tokens; return next significant char position. */
function peekSignificant(tokens: Token[], cursor: Cursor): { ch: string; cursor: Cursor } | null {
  let ti = cursor.tokenIndex;
  let off = cursor.offset;
  while (ti < tokens.length) {
    const t = tokens[ti] as Token;
    if (t.type === "string") return { ch: "\0string", cursor: { tokenIndex: ti, offset: 0 } };
    if (t.type === "comment") {
      ti += 1;
      off = 0;
      continue;
    }
    while (off < t.text.length && /\s/.test(t.text[off] as string)) off += 1;
    if (off < t.text.length) return { ch: t.text[off] as string, cursor: { tokenIndex: ti, offset: off } };
    ti += 1;
    off = 0;
  }
  return null;
}

export const tierAliasCanonicalizeCodemod: Codemod = {
  id: "tier-alias-canonicalize",
  description:
    'Canonicalise tier alias literals: tier:"fast" -> "fast-small", tier:"reasoning" -> "deep-reasoning" (also inside tiers:[...] arrays). String literals only; other strings/comments untouched.',
  transform(sourceText: string, filePath: string): string | null {
    if (!sourceText.includes("tier")) return null;
    const tokens = tokenize(sourceText, langForPath(filePath));
    const replacements = new Map<number, string>();

    for (let ti = 0; ti < tokens.length; ti += 1) {
      const token = tokens[ti] as Token;
      if (token.type !== "code") continue;
      for (const hit of identifiersIn(token.text)) {
        if (hit.name !== "tier" && hit.name !== "tiers") continue;
        // Must be followed by ':' or '=' (but not '==' / '=>').
        const afterKey = peekSignificant(tokens, { tokenIndex: ti, offset: hit.end });
        if (afterKey === null) continue;
        if (afterKey.ch !== ":" && afterKey.ch !== "=") continue;
        const sepToken = tokens[afterKey.cursor.tokenIndex] as Token;
        const afterSepChar = sepToken.text[afterKey.cursor.offset + 1] ?? "";
        if (afterSepChar === "=" || afterSepChar === ">") continue;
        const valuePos = peekSignificant(tokens, {
          tokenIndex: afterKey.cursor.tokenIndex,
          offset: afterKey.cursor.offset + 1,
        });
        if (valuePos === null) continue;

        if (hit.name === "tier") {
          if (valuePos.ch !== "\0string") continue;
          const strToken = tokens[valuePos.cursor.tokenIndex] as Token;
          const repl = canonicalString(strToken);
          if (repl !== null) replacements.set(valuePos.cursor.tokenIndex, repl);
        } else {
          // tiers: [ "fast", ... ]
          if (valuePos.ch !== "[") continue;
          let depth = 1;
          for (let k = valuePos.cursor.tokenIndex; k < tokens.length && depth > 0; k += 1) {
            const t = tokens[k] as Token;
            if (k === valuePos.cursor.tokenIndex) {
              // Count brackets in the remainder of the opening token.
              const rest = t.text.slice(valuePos.cursor.offset + 1);
              for (const c of rest) {
                if (c === "[") depth += 1;
                else if (c === "]") depth -= 1;
              }
              continue;
            }
            if (t.type === "string") {
              const repl = canonicalString(t);
              if (repl !== null) replacements.set(k, repl);
            } else if (t.type === "code") {
              for (const c of t.text) {
                if (c === "[") depth += 1;
                else if (c === "]") depth -= 1;
                if (depth === 0) break;
              }
            }
            if (depth === 0) break;
          }
        }
      }
    }

    if (replacements.size === 0) return null;
    const result = tokens.map((t, idx) => replacements.get(idx) ?? t.text).join("");
    return result === sourceText ? null : result;
  },
};
