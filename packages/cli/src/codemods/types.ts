/**
 * Codemod contract (docs/sdk/08-compat-policy.md §6.3–§6.4, SDK M7).
 *
 * A codemod is a pure text transform: given source text + the file path
 * (for language detection only), return the rewritten text, or null when
 * the file needs no change. Returning null for already-migrated input is
 * what makes `agentstore upgrade` idempotent (§6.4): running a codemod
 * on its own output must be a no-op in every case.
 */
export interface Codemod {
  id: string;
  description: string;
  transform(sourceText: string, filePath: string): string | null;
}
