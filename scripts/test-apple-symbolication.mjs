import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-apple-symbolication-"));
const root = path.resolve(import.meta.dirname, "..");
const crashRoot = path.join(root, "native/apple/Sources/CTraceraCrash");
const source = path.join(crashRoot, "TraceraCrash.c");
const includeDirectory = path.join(crashRoot, "include");
const kscrashIncludeDirectory = path.join(crashRoot, "KSCrash/include");
const mainSource = path.join(directory, "main.c");
const mainObject = path.join(directory, "main.o");
const binary = path.join(directory, "AppleCrashFixture");
const dsym = `${binary}.dSYM`;
const marker = "tracera_known_apple_crash_fixture";
const sourceText = fs.readFileSync(source, "utf8");
const expectedLine = sourceText.slice(0, sourceText.indexOf(marker)).split("\n").length;

function collectSources(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSources(full));
    } else if (entry.name.endsWith(".c") || entry.name.endsWith(".m")) {
      results.push(full);
    }
  }
  return results.sort();
}

try {
  fs.writeFileSync(
    mainSource,
    `extern int ${marker}(int);\nint main(void) { return ${marker}(0); }\n`,
    { mode: 0o600 },
  );
  const objects = [];
  const commonFlags = [
    "-g",
    "-O0",
    "-D_DARWIN_C_SOURCE",
    "-DKSCRASH_NAMESPACE=_Tracera",
    "-I",
    includeDirectory,
    "-I",
    kscrashIncludeDirectory,
  ];
  let index = 0;
  for (const file of collectSources(crashRoot)) {
    const object = path.join(directory, `obj_${index++}_${path.basename(file)}.o`);
    const flags = file.endsWith(".m") ? [...commonFlags, "-fobjc-arc"] : commonFlags;
    execFileSync("clang", [...flags, "-c", file, "-o", object]);
    objects.push(object);
  }
  execFileSync("clang", ["-g", "-O0", "-c", mainSource, "-o", mainObject]);
  execFileSync("clang", [...objects, mainObject, "-framework", "Foundation", "-lz", "-o", binary]);
  execFileSync("dsymutil", [binary, "-o", dsym]);
  const symbols = execFileSync("nm", ["-n", binary], { encoding: "utf8" });
  const match = new RegExp(`^([a-fA-F0-9]+) .* _${marker}$`, "mu").exec(symbols);
  if (!match) throw new Error("known Apple crash symbol is missing");
  const output = execFileSync("dwarfdump", ["--lookup", `0x${match[1]}`, dsym], {
    encoding: "utf8",
  });
  if (
    !output.includes(`DW_AT_name\t("${marker}")`) ||
    !output.includes("TraceraCrash.c") ||
    !output.includes(`line ${expectedLine}`)
  ) {
    throw new Error("dSYM did not restore the expected function, file and line");
  }
  process.stdout.write(
    `verified Apple dSYM symbolication for ${marker} at TraceraCrash.c:${expectedLine}\n`,
  );
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
