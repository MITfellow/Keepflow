/**
 * Secret redaction (M6): masks credentials that might appear in tool
 * outputs, agent text, or previews before they are displayed or logged.
 * Conservative by design — a masked token costs nothing; a leaked one
 * costs trust.
 */

const PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: "Bearer [REDACTED]" },
  { re: /\bsk-[A-Za-z0-9_-]{8,}/g, replacement: "[REDACTED]" },
  { re: /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|client[_-]?secret)\s*[:=]\s*\S+/gi, replacement: "$1=[REDACTED]" },
  { re: /\bstandin_[A-Za-z0-9_-]{8,}/g, replacement: "[REDACTED]" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED]" },
  { re: /\b(ghp|gho|github_pat)_[A-Za-z0-9_]{10,}/g, replacement: "[REDACTED]" },
  { re: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, replacement: "[REDACTED]" },
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const p of PATTERNS) {
    out = out.replace(p.re, p.replacement);
  }
  return out;
}

/** Redact known secret strings (exact values) wherever they appear. */
export function redactValues(text: string, values: string[]): string {
  let out = text;
  for (const v of values) {
    if (v.length >= 8) out = out.split(v).join("[REDACTED]");
  }
  return redactSecrets(out);
}
