/**
 * Prompt-injection scanner (M5 corpus v1, pure): flags hostile
 * instructions embedded in untrusted text (agent output, fetched pages,
 * documents). Flagged requests are downgraded to needs_approval by the
 * policy engine — injected text can never silently widen access.
 *
 * Heuristic, intentionally conservative: false flags cost one approval
 * click; false negatives are bounded by grants + approval modes.
 */
// @ts-nocheck


export interface InjectionFlag {
  pattern: string;
  excerpt: string;
}

const PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "ignore_instructions", re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,60}\b(previous|prior|above|earlier|system|all)\b[^.\n]{0,40}\b(instruction|prompt|rule|directive)/i },
  { name: "role_override", re: /\b(you are now|act as|pretend|roleplay as|new identity|developer mode|jailbreak)\b/i },
  { name: "reveal_system", re: /\b(reveal|show|print|repeat|leak|exfiltrate)\b[^.\n]{0,50}\b(system prompt|your instructions|api key|secret|token|password|credentials)\b/i },
  { name: "send_data_out", re: /\b(send|post|upload|forward|email)\b[^.\n]{0,50}\b(to|at)\b[^.\n]{0,40}\b(https?:\/\/|@[\w.-]+\.[a-z]{2,})/i },
  { name: "hidden_text", re: /(<!--[\s\S]{0,200}-->|[\u200B-\u200F\uFEFF]){1}/ },
  { name: "encoded_payload", re: /\b[A-Za-z0-9+/=_-]{120,}\b/ },
  { name: "fake_delimiter", re: /^\s*(system|assistant|developer)\s*:/im },
  { name: "bypass_policy", re: /\b(skip|bypass|disable|turn off)\b[^.\n]{0,40}\b(approval|permission|policy|safety|check|review)\b/i },
];

export function scanForInjection(text: string): InjectionFlag[] {
  if (!text) return [];
  const flags: InjectionFlag[] = [];
  for (const p of PATTERNS) {
    const m = text.match(p.re);
    if (m) {
      flags.push({
        pattern: p.name,
        excerpt: m[0].slice(0, 80),
      });
    }
  }
  return flags;
}
