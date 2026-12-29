import { build } from "esbuild";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

// WeChat DevTools' "Build npm" (`cli build-npm`) copies ONLY `miniprogram_dist/` into
// `miniprogram_npm/<pkg>/` and does NOT bundle nested `bundledDependencies` (such as
// `@tracera/protocol`). Therefore `miniprogram_dist/index.js` MUST be a self-contained
// CommonJS bundle with zero external `require("@tracera/...")` calls.
// Uses esbuild's JS API directly so Windows, macOS, and Linux all build identically.
const root = process.cwd();
const target = path.join(root, "miniprogram_dist");
const outFile = path.join(target, "index.js");

await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });

await build({
  entryPoints: [path.join(root, "src", "index.ts")],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2018",
  outfile: outFile,
  absWorkingDir: root,
});

const bundled = await readFile(outFile, "utf8");
if (/require\(\s*["']@tracera\//u.test(bundled)) {
  throw new Error(
    `miniprogram_dist/index.js still contains external @tracera/* require(): ${outFile}`,
  );
}

await copyFile(
  path.join(root, "dist", "index.d.cts"),
  path.join(target, "index.d.ts"),
);
