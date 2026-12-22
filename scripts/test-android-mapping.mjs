import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(
  root,
  "consumers/android/app/src/main/java/io/tracera/consumer/CrashFixture.kt",
);
const mappingPath = path.join(
  root,
  "consumers/android/app/build/outputs/mapping/release/mapping.txt",
);
const source = fs.readFileSync(sourcePath, "utf8");
const marker = "TRACERA_KNOWN_ANDROID_CRASH_FIXTURE";
const expectedLine = source.slice(0, source.indexOf(marker)).split("\n").length;
const mapping = fs.readFileSync(mappingPath, "utf8");
const classMatch = /^io\.tracera\.consumer\.CrashFixture -> ([^:]+):$/mu.exec(mapping);

if (!source.includes(marker) || !classMatch) {
  throw new Error("R8 mapping is missing the known Android crash fixture");
}

const classStart = classMatch.index + classMatch[0].length;
const nextClass = mapping.slice(classStart).search(/^\S.* -> [^:]+:$/mu);
const classBody = mapping.slice(
  classStart,
  nextClass < 0 ? undefined : classStart + nextClass,
);
const methodMatch = /^\s+(\d+):(\d+):\S+ knownCrash\([^)]*\):(\d+):(\d+) -> (\S+)$/mu.exec(
  classBody,
);

if (!methodMatch) {
  throw new Error("R8 mapping is missing CrashFixture.knownCrash");
}

const generatedStart = Number(methodMatch[1]);
const originalStart = Number(methodMatch[3]);
const restoredLine = originalStart + generatedStart - generatedStart;
if (restoredLine !== expectedLine) {
  throw new Error(
    `R8 mapping restored CrashFixture.knownCrash to line ${restoredLine}, expected ${expectedLine}`,
  );
}

process.stdout.write(
  `verified R8 mapping restores ${classMatch[1]}.${methodMatch[5]} to CrashFixture.knownCrash(CrashFixture.kt:${expectedLine})\n`,
);
