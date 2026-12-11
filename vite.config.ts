import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";

const require = createRequire(import.meta.url);
const bufferPackage = require.resolve("buffer/");

export default defineConfig({
  ssr: { noExternal: true },
  resolve: { alias: [
    {find:"@",replacement:fileURLToPath(new URL("./src", import.meta.url))},
    {find:/^@coral-xyz\/anchor$/,replacement:createRequire(import.meta.url).resolve("@coral-xyz/anchor").replace("/dist/cjs/", "/dist/browser/")},
    {find:/^bigint-buffer$/,replacement:require.resolve("bigint-buffer").replace(/node\.js$/, "browser.js")},
  ] },
  plugins: [
    {
      name: "hax-client-buffer",
      enforce: "pre",
      applyToEnvironment: (env) => env.name === "client",
      resolveId: (id) => id === "node:buffer" || id === "buffer" ? bufferPackage : null,
    },
    tailwindcss(),
    tanstackStart(),
    react(),
    // npm start runs the .output/server/index.mjs entry emitted by this preset.
    nitro({ preset: "node-server" }),
  ],
});
