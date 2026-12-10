/**
 * Shared render-time safety/bounding helpers for agent-ui.
 * All agent-authored strings are untrusted (S-085); links are only
 * rendered for credential-free https URLs or host-supplied same-origin
 * paths, and every list/text render is bounded so a hostile payload
 * cannot exhaust the host page.
 */

/** True for credential-free https URLs only. */
export function isSafeHttpsUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** True for same-origin absolute paths ("/…", never "//host/…"). L-1:
 *  WHATWG URL parsing strips tabs/newlines, so any whitespace, control
 *  char, or backslash anywhere is rejected outright. */
export function isSafeSameOriginPath(raw: string): boolean {
  // eslint-disable-next-line no-control-regex -- control chars are exactly what this rejects
  if (/[\s\\<>\u0000-\u001F\u007F]/.test(raw)) return false;
  return raw.startsWith("/") && !raw.startsWith("//");
}

/** True when a host-supplied href is safe to render as a link. */
export function isSafeHref(raw: string | undefined): raw is string {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    (isSafeHttpsUrl(raw) || isSafeSameOriginPath(raw))
  );
}

/** Display text for a table/key-value cell (null renders as an em dash). */
export function formatCellValue(value: string | number | boolean | null): string {
  if (value === null) return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return String(value);
}

/** Format integer minor units as localized currency (exponent-aware). */
export function formatMinorUnits(amountMinor: number, currency: string): string {
  try {
    const formatter = new Intl.NumberFormat("en", {
      style: "currency",
      currency,
    });
    const exponent = formatter.resolvedOptions().maximumFractionDigits ?? 2;
    return formatter.format(amountMinor / 10 ** exponent);
  } catch {
    return `${amountMinor} ${currency} (minor units)`;
  }
}

/** Bound a long string for display, reporting whether it was cut. */
export function boundText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(0, maxChars), truncated: true };
}
