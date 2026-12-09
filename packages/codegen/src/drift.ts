/**
 * Drift comparison for @agentstore/codegen (docs/sdk/08-compat-policy.md
 * D-1: generated TS is committed; CI regenerates in memory and fails on
 * any diff — never silently regenerates).
 *
 * This module is pure (map in, report out) so the comparison itself is
 * unit-testable without touching the filesystem.
 */

export interface DriftResult {
  /** Generated files that are not committed. */
  missing: string[];
  /** Committed generated files with no schema anymore. */
  extra: string[];
  /** Files present on both sides with different content. */
  differing: string[];
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function sortedKeys(map: Map<string, string>): string[] {
  return [...map.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Diff committed generated files against freshly generated ones.
 * Line endings are normalised before comparison (Windows checkouts),
 * everything else is byte-exact.
 */
export function diffGenerated(
  committed: Map<string, string>,
  generated: Map<string, string>,
): DriftResult {
  const missing: string[] = [];
  const extra: string[] = [];
  const differing: string[] = [];

  for (const name of sortedKeys(generated)) {
    const committedText = committed.get(name);
    if (committedText === undefined) {
      missing.push(name);
    } else if (normalizeLineEndings(committedText) !== normalizeLineEndings(generated.get(name) ?? "")) {
      differing.push(name);
    }
  }
  for (const name of sortedKeys(committed)) {
    if (!generated.has(name)) extra.push(name);
  }
  return { missing, extra, differing };
}

export function hasDrift(result: DriftResult): boolean {
  return result.missing.length > 0 || result.extra.length > 0 || result.differing.length > 0;
}

export function formatDrift(result: DriftResult): string {
  const lines: string[] = [];
  for (const name of result.missing) lines.push(`  missing (generated but not committed): ${name}`);
  for (const name of result.extra) lines.push(`  extra (committed but no longer generated): ${name}`);
  for (const name of result.differing) lines.push(`  differs from committed: ${name}`);
  return lines.join("\n");
}
