import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const GATEWAY_ONLY = "Call AI models only through the AI gateway (convex/ai/gateway.ts → runAi).";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // M01.9: model calls go through the AI gateway only.
  {
    files: ["**/*.{ts,tsx,js,mjs}"],
    ignores: ["convex/ai/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "@anthropic-ai/sdk", message: GATEWAY_ONLY },
            { name: "openai", message: GATEWAY_ONLY },
            { name: "ai", message: GATEWAY_ONLY },
          ],
          patterns: [{ group: ["**/ai/concentrate", "**/ai/concentrate.ts"], message: GATEWAY_ONLY }],
        },
      ],
      "no-restricted-syntax": [
        "error",
        { selector: "Literal[value=/api\\.concentrate\\.ai/]", message: GATEWAY_ONLY },
        { selector: "TemplateElement[value.raw=/api\\.concentrate\\.ai/]", message: GATEWAY_ONLY },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "convex/_generated/**",
  ]),
]);

export default eslintConfig;
