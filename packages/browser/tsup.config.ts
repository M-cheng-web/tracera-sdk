import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: { index: "src/index.ts", plugin: "src/plugin.ts" },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    clean: true,
    platform: "browser",
    target: "es2020",
    external: ["@tracera/protocol"],
    noExternal: ["@tracera/internal-core"],
  },
  {
    entry: { index: "src/iife.ts" },
    format: ["iife"],
    globalName: "Tracera",
    minify: true,
    sourcemap: true,
    clean: false,
    outDir: "dist/iife",
    platform: "browser",
    target: "es2020",
    noExternal: ["@tracera/internal-core", "@tracera/protocol"],
  },
]);
