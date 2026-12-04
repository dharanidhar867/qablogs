import { readFile } from "node:fs/promises";
import { defineConfig, type Plugin } from "vitest/config";

/**
 * Convex's bundler turns `import mod from "./x.wasm"` into a compiled WebAssembly.Module.
 * Convex Auth's password hashing (password-hash-wasm) relies on that, so tests mirror it.
 */
function wasmAsModule(): Plugin {
  return {
    name: "wasm-as-module",
    enforce: "pre",
    async load(id) {
      const file = id.split("?")[0];
      if (!file.endsWith(".wasm")) return null;
      const base64 = (await readFile(file)).toString("base64");
      return `const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), (c) => c.charCodeAt(0));
export default new WebAssembly.Module(bytes);`;
    },
  };
}

export default defineConfig({
  plugins: [wasmAsModule()],
  test: {
    // Convex function tests run in the edge runtime (like Convex's default runtime).
    // Node-runtime helpers opt in per file with `// @vitest-environment node`.
    environment: "edge-runtime",
    server: { deps: { inline: ["convex-test", "password-hash-wasm", /@convex-dev\//] } },
    include: ["convex/**/*.test.ts", "shared/**/*.test.ts"],
    // The first test in each file loads every component (auth, workflow, 8 workpools, rate
    // limiter); under a parallel full run that alone can pass the 5 s default.
    testTimeout: 20_000,
    // Set automatically on real deployments; Convex Auth reads them to check token issuers.
    env: {
      CONVEX_CLOUD_URL: "https://test-deployment.convex.cloud",
      CONVEX_SITE_URL: "https://test-deployment.convex.site",
    },
  },
});
