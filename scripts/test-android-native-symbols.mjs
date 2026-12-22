import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
function llvmTool(name, fallback) {
  const ndk =
    process.env.ANDROID_NDK_HOME ??
    (process.env.ANDROID_HOME
      ? path.join(process.env.ANDROID_HOME, "ndk/28.0.13004108")
      : null);
  if (ndk) {
    const prebuilt = path.join(ndk, "toolchains/llvm/prebuilt");
    if (fs.existsSync(prebuilt)) {
      for (const host of fs.readdirSync(prebuilt).sort()) {
        const candidate = path.join(prebuilt, host, "bin", name);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return fallback;
}

const buildRoot = path.join(
  root,
  "native/android/tracera-android/build/intermediates/cxx/RelWithDebInfo",
);
const buildDirectory = fs
  .readdirSync(buildRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(buildRoot, entry.name))
  .sort()
  .at(-1);
const library = path.join(buildDirectory, "obj/arm64-v8a/libtracera_crash.so");
const source = path.join(
  root,
  "native/android/tracera-android/src/main/cpp/tracera_crash.cpp",
);
const marker = "tracera_known_android_native_crash_fixture";
const sourceText = fs.readFileSync(source, "utf8");
const firstInstruction = "return value + 42;";
const expectedLine = sourceText
  .slice(0, sourceText.indexOf(firstInstruction))
  .split("\n").length;
const nm = llvmTool("llvm-nm", "nm");
const dwarfdump = llvmTool("llvm-dwarfdump", "dwarfdump");
const symbols = execFileSync(nm, ["-n", library], { encoding: "utf8" });
const match = new RegExp(`^([0-9a-fA-F]+) [A-Za-z] _?${marker}$`, "mu").exec(symbols);

if (!match) throw new Error("Android native crash fixture symbol is missing");

const details = execFileSync(dwarfdump, [`--lookup=0x${match[1]}`, library], {
  encoding: "utf8",
});
if (!details.includes(marker) || !details.includes("tracera_crash.cpp")) {
  throw new Error("Android native symbols did not restore the fixture function and source file");
}
const lineMatch = /Line info: file '.*tracera_crash\.cpp', line (\d+)/u.exec(details);
if (!lineMatch || Number(lineMatch[1]) !== expectedLine) {
  throw new Error(
    `Android native symbols restored line ${lineMatch?.[1] ?? "unknown"}, expected ${expectedLine}`,
  );
}

process.stdout.write(
  `verified Android native symbols restore ${marker} to tracera_crash.cpp:${expectedLine}\n`,
);
