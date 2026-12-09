/**
 * `@agentstore/lint-ts` — ESLint flat-config plugin implementing the
 * TypeScript half of the lint catalog in `docs/sdk/06-security-model.md`
 * §8.1 (L-* IDs) plus the determinism rules from `04-semantics.md` §3.3/§4.4.
 *
 * Linters are static and advisory (06 §8): they shift failures left, but
 * the sandbox + host kernel remain the enforcers — a clean lint never
 * grants capability. Rule IDs are stable (`agentstore/<name>`); see
 * README.md for the catalog-to-rule mapping and per-rule limits.
 */
import type { Rule } from "eslint";
import { noDirectFs } from "./rules/no-direct-fs.js";
import { noDirectNetwork } from "./rules/no-direct-network.js";
import { noEval } from "./rules/no-eval.js";
import { noInterpolatedStepName } from "./rules/no-interpolated-step-name.js";
import { noMutatingGlobals } from "./rules/no-mutating-globals.js";
import { noNonidempotentInRetry } from "./rules/no-nonidempotent-in-retry.js";
import { noUnrecordedRandom } from "./rules/no-unrecorded-random.js";
import { noUnrecordedTime } from "./rules/no-unrecorded-time.js";

/** Single registry of every rule shipped by this package, keyed by bare name. */
export const RULES = {
  "no-unrecorded-time": noUnrecordedTime,
  "no-unrecorded-random": noUnrecordedRandom,
  "no-direct-network": noDirectNetwork,
  "no-direct-fs": noDirectFs,
  "no-eval": noEval,
  "no-nonidempotent-in-retry": noNonidempotentInRetry,
  "no-interpolated-step-name": noInterpolatedStepName,
  "no-mutating-globals": noMutatingGlobals,
} as const satisfies Record<string, Rule.RuleModule>;

export type AgentstoreRuleName = keyof typeof RULES;

/** Full rule ID as used in consumer configs (`agentstore/no-direct-fs`). */
export type AgentstoreRuleId = `agentstore/${AgentstoreRuleName}`;

export interface AgentstoreRecommendedConfig {
  plugins: { agentstore: AgentstorePlugin };
  rules: Record<AgentstoreRuleId, "error" | "warn">;
}

export interface AgentstorePlugin {
  rules: typeof RULES;
  configs: { recommended: AgentstoreRecommendedConfig };
}

/** Errors for the ambient-authority rules (06 §8.1 E), warnings for the best-effort determinism heuristics. */
const RECOMMENDED_RULES: AgentstoreRecommendedConfig["rules"] = {
  "agentstore/no-unrecorded-time": "error",
  "agentstore/no-unrecorded-random": "error",
  "agentstore/no-direct-network": "error",
  "agentstore/no-direct-fs": "error",
  "agentstore/no-eval": "error",
  "agentstore/no-nonidempotent-in-retry": "warn",
  "agentstore/no-interpolated-step-name": "warn",
  "agentstore/no-mutating-globals": "warn",
};

export const plugin: AgentstorePlugin = {
  rules: RULES,
  configs: {
    // Placeholder replaced below: the recommended config must reference
    // the plugin object itself (ESLint flat-config convention).
    recommended: undefined as unknown as AgentstoreRecommendedConfig,
  },
};

const recommended: AgentstoreRecommendedConfig = {
  plugins: { agentstore: plugin },
  rules: RECOMMENDED_RULES,
};
plugin.configs.recommended = recommended;

/** Flat-config presets. `configs.recommended` registers the plugin under `agentstore`. */
export const configs: AgentstorePlugin["configs"] = plugin.configs;

export default plugin;
