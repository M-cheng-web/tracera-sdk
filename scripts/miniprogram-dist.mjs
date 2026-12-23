import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// WeChat DevTools' "Build npm" only resolves `.js` entries, so packages used by
// Mini Programs also publish their CommonJS bundle as miniprogram_dist/index.js.
const root = process.cwd();
const target = path.join(root, "miniprogram_dist");
await rm(target, { recursive: true, force: true });
await mkdir(target);
const bundle = await readFile(path.join(root, "dist/index.cjs"), "utf8");
await writeFile(
  path.join(target, "index.js"),
  bundle.replace(/\n\/\/# sourceMappingURL=.*\s*$/u, "\n"),
);
await copyFile(
  path.join(root, "dist/index.d.cts"),
  path.join(target, "index.d.ts"),
);
