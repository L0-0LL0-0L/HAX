import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { nitro } from "nitro/vite";
import { defineConfig } from "vite";

export default defineConfig({
  ssr: { noExternal: true },
  resolve: { alias: [
    {find:"@",replacement:fileURLToPath(new URL("./src", import.meta.url))},
    {find:/^@coral-xyz\/anchor$/,replacement:createRequire(import.meta.url).resolve("@coral-xyz/anchor").replace("/dist/cjs/", "/dist/browser/")},
  ] },
  plugins: [
    tailwindcss(),
    tanstackStart(),
    react(),
    // npm start runs the .output/server/index.mjs entry emitted by this preset.
    nitro({ preset: "node-server" }),
  ],
});
