/**
 * Model provider abstraction (M7): agents never hold provider keys —
 * the platform calls the model here. Two honest modes:
 *  - deterministic-fake: no key configured; canned, reproducible
 *    completions (reported distinctly as providerKind).
 *  - openai-compatible: MODEL_API_KEY + MODEL_BASE_URL set; real HTTP
 *    call with timeout, usage-based integer cost in minor units.
 * Fetch is injectable for tests (no real network in CI).
 */

export interface CompletionInput {
  system: string;
  task: string;
  tier: string;
}

export interface Completion {
  text: string;
  costMinor: number;
  usage: { promptTokens: number; completionTokens: number };
}

export interface ModelProvider {
  kind: "deterministic-fake" | "openai-compatible";
  complete(input: CompletionInput): Promise<Completion>;
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export class DeterministicFakeProvider implements ModelProvider {
  readonly kind = "deterministic-fake" as const;

  async complete(input: CompletionInput): Promise<Completion> {
    const task = input.task.trim();
    const text = [
      `Plan: handle "${task}" step by step.`,
      "Draft: using only approved tools and sample-safe actions, prepare the result for your review.",
      "Done: nothing irreversible was sent or changed without approval.",
    ].join(" ");
    const promptTokens = Math.ceil((input.system.length + task.length) / 4);
    const completionTokens = Math.ceil(text.length / 4);
    return {
      text,
      costMinor: Math.max(1, Math.ceil((promptTokens + completionTokens) / 100)),
      usage: { promptTokens, completionTokens },
    };
  }
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly kind = "openai-compatible" as const;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
    private readonly priceMinorPer1k: number,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  async complete(input: CompletionInput): Promise<Completion> {
    const res = await this.fetchFn(`${this.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: "system", content: input.system },
          { role: "user", content: input.task },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new Error(`model provider responded ${res.status}`);
    }
    const body = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = body.choices?.[0]?.message?.content ?? "";
    const promptTokens = body.usage?.prompt_tokens ?? 0;
    const completionTokens = body.usage?.completion_tokens ?? 0;
    const costMinor = Math.max(
      1,
      Math.ceil(((promptTokens + completionTokens) / 1000) * this.priceMinorPer1k),
    );
    return { text, costMinor, usage: { promptTokens, completionTokens } };
  }
}

export interface ModelConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  priceMinorPer1k?: number;
}

export function getProvider(config: ModelConfig, fetchFn?: FetchFn): ModelProvider {
  if (config.apiKey && config.baseUrl) {
    return new OpenAICompatibleProvider(
      config.baseUrl,
      config.apiKey,
      config.model ?? "gpt-4o-mini",
      config.priceMinorPer1k ?? 10,
      fetchFn ?? fetch,
    );
  }
  return new DeterministicFakeProvider();
}
