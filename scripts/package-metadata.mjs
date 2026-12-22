import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageDirectory = path.resolve(process.argv[3] ?? process.cwd());
if (!packageDirectory.startsWith(`${path.join(root, "packages")}${path.sep}`)) {
  throw new Error("package metadata target must be a public package directory");
}
const files = ["LICENSE", "NOTICE"];
if (process.argv[2] === "prepare") {
  await Promise.all(files.map(async (name) => {
    await writeFile(path.join(packageDirectory, name), await readFile(path.join(root, name)));
  }));
} else if (process.argv[2] === "clean") {
  await Promise.all(files.map(async (name) => {
    const target = path.join(packageDirectory, name);
    const [expected, actual] = await Promise.all([
      readFile(path.join(root, name)),
      readFile(target).catch(() => null),
    ]);
    if (actual?.equals(expected)) await unlink(target);
  }));
} else {
  throw new Error("expected prepare or clean");
}
