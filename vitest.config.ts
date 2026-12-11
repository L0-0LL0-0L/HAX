import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    server: { deps: { inline: ["@meteora-ag/dlmm"] } },
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
  },
  resolve: {
    alias: [{find:"@",replacement:fileURLToPath(new URL("./src",import.meta.url))},{find:/^@coral-xyz\/anchor$/,replacement:createRequire(import.meta.url).resolve("@coral-xyz/anchor").replace("/dist/cjs/", "/dist/browser/")}],
  },
});
