/**
 * Codemod `budget-field-rename` (SDK M7).
 *
 * Renames the superseded budget field `budgetCapMinorUnits`:
 * - inside a budget object (`budget: { budgetCapMinorUnits: n }`) or
 *   after a `.budget.` access (`opts.budget.budgetCapMinorUnits`)
 *   -> `amountMinor` (App.C budget-object shape, see
 *   packages/sdk-ts/src/patterns.ts header);
 * - otherwise (opts-object position, e.g. `ctx.scope({ budgetCapMinorUnits })`,
 *   `parallel({ budgetCapMinorUnits })`, or a same-named local)
 *   -> `budgetMinor` (Layer-1 opts shape).
 *
 * Quoted keys (`"budgetCapMinorUnits": n`) in key position are renamed
 * the same way. Word boundaries are honoured (identifiers are matched
 * whole) and strings/comments are never rewritten except quoted keys.
 *
 * Limits (documented, deliberate): recognised via a rough scanner, not
 * an AST — the budget-object context is recognised from a `budget : {`
 * / `budget = {` sequence at any nesting depth and from `.budget.`
 * member access only. Python `budget=dict(...)` call context is not
 * recognised (falls back to `budgetMinor`). Identifiers inside template
 * `${...}` / f-string expressions and regex literals are not renamed.
 * Idempotent: the replacement names contain no `budgetCapMinorUnits`.
 */
import { identifiersIn, langForPath, simpleStringParts, tokenize, type Token } from "./scan.js";
import type { Codemod } from "./types.js";

const OLD = "budgetCapMinorUnits";

function nextSignificantIsKey(tokens: Token[], from: number): boolean {
  for (let k = from + 1; k < tokens.length; k += 1) {
    const t = tokens[k] as Token;
    if (t.type === "comment") continue;
    if (t.type === "string") return false;
    const trimmed = t.text.trimStart();
    if (trimmed === "") continue;
    const c = trimmed[0] as string;
    return c === ":" || c === "=";
  }
  return false;
}

export const budgetFieldRenameCodemod: Codemod = {
  id: "budget-field-rename",
  description:
    "Rename superseded budgetCapMinorUnits field: amountMinor inside budget objects / after .budget., budgetMinor in opts-object positions. Skips strings (except quoted keys) and comments.",
  transform(sourceText: string, filePath: string): string | null {
    if (!sourceText.includes(OLD)) return null;
    const tokens = tokenize(sourceText, langForPath(filePath));
    const out: string[] = [];
    let changed = false;
    // Stack of `{` contexts; true when opened as a budget-object value.
    const braceStack: boolean[] = [];
    let pendingBudget = 0; // 1 = saw `budget`, 2 = saw `budget :`/`=`, awaiting `{`
    let codeTail = "";

    const replacement = (): string => {
      const tail = codeTail.trimEnd();
      // Member access wins over surrounding context: `opts.budget.x`
      // reads the budget object, `opts.x` reads an opts field.
      if (tail.endsWith(".budget.")) return "amountMinor";
      if (/[A-Za-z_$][A-Za-z0-9_$]*\.$/.test(tail)) return "budgetMinor";
      return braceStack.some(Boolean) ? "amountMinor" : "budgetMinor";
    };

    const scanGap = (gap: string): void => {
      for (const ch of gap) {
        if (ch === "{") {
          braceStack.push(pendingBudget === 2);
          pendingBudget = 0;
        } else if (ch === "}") {
          braceStack.pop();
          pendingBudget = 0;
        } else if (ch === ";") {
          pendingBudget = 0;
        } else if ((ch === ":" || ch === "=") && pendingBudget === 1) {
          pendingBudget = 2;
        } else if (!/\s/.test(ch) && pendingBudget === 2) {
          // Any other significant token between `budget:` and `{`
          // cancels the budget-object expectation.
          if (ch !== "," && ch !== "." && ch !== "(" && ch !== "[") pendingBudget = 0;
        }
      }
      codeTail += gap;
    };

    for (let ti = 0; ti < tokens.length; ti += 1) {
      const token = tokens[ti] as Token;
      if (token.type === "comment") {
        out.push(token.text);
        continue;
      }
      if (token.type === "string") {
        const parts = simpleStringParts(token);
        if (parts !== null && parts.content === OLD && nextSignificantIsKey(tokens, ti)) {
          out.push(`${parts.quote}${replacement()}${parts.quote}`);
          changed = true;
        } else {
          out.push(token.text);
        }
        codeTail += token.text;
        pendingBudget = 0;
        continue;
      }
      // Code token: walk identifiers in order, scanning gaps for braces.
      let cursor = 0;
      for (const hit of identifiersIn(token.text)) {
        const gap = token.text.slice(cursor, hit.start);
        scanGap(gap);
        if (hit.name === OLD) {
          const repl = replacement();
          out.push(gap, repl);
          codeTail += repl;
          pendingBudget = 0;
          changed = true;
        } else {
          out.push(gap, hit.name);
          codeTail += hit.name;
          // Only an immediately-preceding `budget` identifier may arm
          // the `budget : {` expectation; any other identifier disarms
          // it so state cannot leak across statements.
          pendingBudget = hit.name === "budget" ? 1 : 0;
        }
        cursor = hit.end;
      }
      const tailGap = token.text.slice(cursor);
      scanGap(tailGap);
      out.push(tailGap);
    }

    if (!changed) return null;
    const result = out.join("");
    return result === sourceText ? null : result;
  },
};
