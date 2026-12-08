import type { PermissionScope } from "./api/contract";

/**
 * Plain-language permission summary (brief §9.6.8, §7.10): one sentence
 * generated from the manifest scopes. Reads first, then sends/spends.
 */
export function summarizePermissions(permissions: PermissionScope[]): string {
  const reads = permissions.filter(
    (p) => p.scope.includes(":read") || p.scope.includes("read"),
  );
  const sends = permissions.filter(
    (p) => p.scope.includes("send") || p.scope.includes("write"),
  );
  const spends = permissions.filter((p) => p.scope.includes("money") || p.scope.includes("spend"));

  const noun = (scope: string) =>
    scope
      .replace(/:.*$/, "")
      .replace(/^(mail|calendar|files|web|repo)$/, (m) =>
        ({ mail: "email", calendar: "your calendar", files: "files", web: "the web", repo: "code" })[m] ?? m,
      );

  const parts: string[] = [];
  if (reads.length > 0) {
    const names = [...new Set(reads.map((r) => noun(r.scope)))].slice(0, 2);
    parts.push(`Reads ${names.join(" and ")}.`);
  }
  const sendAlways = sends.some((s) => s.alwaysRequiresApproval);
  if (sends.length > 0) {
    parts.push(
      sendAlways
        ? "Can send messages after asking you."
        : "Can send messages and make changes on your behalf.",
    );
  }
  parts.push(spends.length > 0 ? "Can spend within the cap you set." : "Cannot spend money.");
  return parts.join(" ");
}
