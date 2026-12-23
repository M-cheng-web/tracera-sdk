import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const forbidden = [
  /\/Users\//,
  /[A-Za-z]:\\Users\\/,
  /workspace:\*/,
  // A dependency specifier has no space after the colon, unlike `file: string`.
  /(?:^|[^A-Za-z0-9_])(?:file|link):(?!\s)/,
];

async function visit(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) await visit(target);
    else if (entry.name.endsWith(".map")) {
      const content = await readFile(target, "utf8");
      const hit = forbidden.find((pattern) => pattern.test(content));
      if (hit) throw new Error(`${path.relative(root, target)} contains ${hit}`);
    }
  }
}

await visit(path.join(root, "packages"));
console.log("source maps contain no local absolute paths or local dependency specifiers");
