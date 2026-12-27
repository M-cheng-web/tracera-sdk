import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const budgets = [
  ["Browser IIFE", "packages/browser/dist/iife/index.global.js", 55 * 1024],
  ["WeChat MiniApp ESM", "packages/wechat-miniapp/dist/index.js", 40 * 1024],
];
for (const [label, relative, maximum] of budgets) {
  const file = path.join(root, String(relative));
  const source = await readFile(file);
  const gzip = gzipSync(source).byteLength;
  const raw = (await stat(file)).size;
  if (gzip > Number(maximum)) throw new Error(`${label} gzip ${gzip} exceeds ${maximum}`);
  console.log(`${label}: raw=${raw} gzip=${gzip} budget=${maximum}`);
}

for (const directory of ["plugin-page-spy", "plugin-record-screen"]) {
  const file = path.join(root, "packages", directory, "dist", "index.js");
  const source = await readFile(file, "utf8");
  if (directory === "plugin-page-spy" && !source.includes('import("@huolala-tech/page-spy-browser")')) {
    throw new Error("plugin-page-spy does not preserve the upstream dynamic import");
  }
  if (directory === "plugin-record-screen" && !source.includes('import("rrweb")')) {
    throw new Error("plugin-record-screen does not preserve the rrweb dynamic import");
  }
  // The bundled upstream runtimes are each larger than 250 KiB.
  if (directory.startsWith("plugin-") && (await stat(file)).size > 48 * 1024) {
    throw new Error(`${directory} wrapper is large enough to indicate a bundled runtime`);
  }
}
