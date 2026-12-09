/**
 * Tiny class-name joiner for string/conditional classes.
 * Intentionally narrower than web's clsx-based `cn` (apps/web/src/lib/cn.ts):
 * `@agentstore/ui` carries zero runtime dependencies, and every call site
 * here passes only strings, false, null, or undefined.
 */
export function cx(
  ...inputs: Array<string | false | null | undefined>
): string {
  return inputs.filter(Boolean).join(" ");
}
