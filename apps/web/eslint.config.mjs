import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { FlatCompat } from "@eslint/eslintrc";
import js from "@eslint/js";

/**
 * Token discipline (brief §2 "Tokens only"): raw hex colors and arbitrary
 * Tailwind values are banned outside the design-token layer. Implemented
 * as a tiny local plugin so `pnpm lint` enforces design law.
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const compat = new FlatCompat({
  baseDirectory: __dirname,
  recommendedConfig: js.configs.recommended,
});

const HEX_RE = /#[0-9a-fA-F]{3,8}\b/;
// Arbitrary values: w-[51px], duration-[100ms] — but NOT Radix data
// variants (data-[state=checked]:..., data-[highlighted]:...).
const ARBITRARY_RE = /(?<!data)-\[[^\]=]+\]/;

function isTokenLayerFile(filename) {
  const f = filename.replace(/\\/g, "/");
  return (
    f.includes("tokens.css") ||
    f.includes("globals.css") ||
    f.includes("/design/") ||
    f.includes("specimen") ||
    f.includes(".stories.")
  );
}

const tokenPlugin = {
  rules: {
    "no-raw-hex": {
      meta: { type: "problem" },
      create(context) {
        const filename = context.filename ?? "";
        if (isTokenLayerFile(filename)) return {};
        const check = (text, node) => {
          if (typeof text === "string" && HEX_RE.test(text)) {
            context.report({
              node,
              message:
                "Raw hex color forbidden — use a design token (src/design/tokens.css).",
            });
          }
        };
        return {
          Literal(node) {
            check(node.value, node);
          },
          TemplateLiteral(node) {
            for (const quasi of node.quasis) check(quasi.value.cooked, node);
          },
        };
      },
    },
    "no-arbitrary-values": {
      meta: { type: "problem" },
      create(context) {
        return {
          JSXAttribute(node) {
            if (node.name?.name !== "className" && node.name?.name !== "class") return;
            const v = node.value;
            let text = "";
            if (v?.type === "Literal") text = String(v.value ?? "");
            else if (v?.type === "JSXExpressionContainer" && v.expression?.type === "Literal") {
              text = String(v.expression.value ?? "");
            }
            if (text && ARBITRARY_RE.test(text)) {
              context.report({
                node,
                message:
                  "Arbitrary Tailwind value forbidden — add a token instead (brief §2).",
              });
            }
          },
        };
      },
    },
  },
};

const config = [
  ...compat.extends("next/core-web-vitals"),
  {
    plugins: { agentstore: tokenPlugin },
    rules: {
      "agentstore/no-raw-hex": "error",
      "agentstore/no-arbitrary-values": "error",
    },
  },
  {
    ignores: [".next/**", "node_modules/**", "next-env.d.ts", "public/**", "storybook-static/**", "test-results/**", "playwright-report/**"],
  },
];

export default config;
