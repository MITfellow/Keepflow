/**
 * Built-in upgrade codemods (SDK M7). Coordinator note: `agent upgrade`
 * dispatch in cli.ts should call `listCodemods()` / `runUpgrade()` from
 * ../upgrade.js; this barrel is the registry to extend with future
 * per-major codemods (08 §6.3: one codemod set per SDK major).
 */
import { budgetFieldRenameCodemod } from "./budget-field-rename.js";
import { tierAliasCanonicalizeCodemod } from "./tier-alias-canonicalize.js";
import type { Codemod } from "./types.js";

export type { Codemod } from "./types.js";
export { budgetFieldRenameCodemod } from "./budget-field-rename.js";
export { tierAliasCanonicalizeCodemod } from "./tier-alias-canonicalize.js";

export const ALL_CODEMODS: readonly Codemod[] = [
  budgetFieldRenameCodemod,
  tierAliasCanonicalizeCodemod,
];
