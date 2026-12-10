import js from "@eslint/js";
import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";

/**
 * agent-ui lint: TypeScript recommended + security guardrails for
 * agent-authored content. Agent UI text is untrusted: raw HTML must
 * never reach the DOM (docs/sdk/06-security-model.md §13/T-24, S-085).
 */
export default [
  {
    ignores: ["node_modules/**", "storybook-static/**", "dist/**", "coverage/**"],
  },
  js.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mjs}"],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      "@typescript-eslint": tsPlugin,
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      // TypeScript already resolves names; no-undef only false-positives
      // on DOM/Node globals in .ts/.tsx files.
      "no-undef": "off",
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message:
            "dangerouslySetInnerHTML is forbidden in agent-ui: agent-authored content is untrusted. Render React text nodes only.",
        },
      ],
    },
  },
];
