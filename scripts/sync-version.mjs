import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = readFileSync(path.join(root, "VERSION"), "utf8").trim();
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) {
  throw new Error("VERSION must contain one semantic Suite version");
}

for (const manifestPath of [
  path.join(root, "package.json"),
  ...readdirSync(path.join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(root, "packages", entry.name, "package.json")),
]) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.version = version;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function replace(pathname, pattern, value) {
  const source = readFileSync(pathname, "utf8");
  if (!pattern.test(source)) throw new Error(`version marker not found in ${pathname}`);
  const next = source.replace(pattern, value);
  if (source !== next) writeFileSync(pathname, next);
}

replace(
  path.join(root, "packages/internal-core/src/index.ts"),
  /export const SDK_VERSION = "[^"]+";/u,
  `export const SDK_VERSION = "${version}";`,
);
replace(
  path.join(root, "agent/system/tracera.go"),
  /var Version = "[^"]+"/u,
  `var Version = "${version}"`,
);
replace(
  path.join(root, "native/apple/Sources/Tracera/Client.swift"),
  /public let TRACERA_APPLE_SDK_VERSION = "[^"]+"/u,
  `public let TRACERA_APPLE_SDK_VERSION = "${version}"`,
);
replace(
  path.join(root, "native/apple/Tracera.podspec"),
  /spec\.version = "[^"]+"/u,
  `spec.version = "${version}"`,
);
replace(
  path.join(root, "native/android/tracera-android/build.gradle.kts"),
  /^version = "[^"]+"/mu,
  `version = "${version}"`,
);
replace(
  path.join(root, "native/android/tracera-android/build.gradle.kts"),
  /buildConfigField\("String", "TRACERA_SDK_VERSION", "\\"[^\\]+\\""\)/u,
  `buildConfigField("String", "TRACERA_SDK_VERSION", "\\"${version}\\"")`,
);
replace(
  path.join(root, "native/android/tracera-android/src/main/java/io/tracera/sdk/TraceraClient.kt"),
  /const val VERSION = "[^"]+"/u,
  `const val VERSION = "${version}"`,
);
for (const pathname of [
  path.join(root, "consumers/android/app/build.gradle.kts"),
  path.join(root, "consumers/android/core-app/build.gradle.kts"),
]) {
  replace(
    pathname,
    /io\.tracera:tracera-android:[0-9A-Za-z.-]+/u,
    `io.tracera:tracera-android:${version}`,
  );
}
replace(
  path.join(root, "cli/artifacts/main.go"),
  /const version = "[^"]+"/u,
  `const version = "${version}"`,
);

process.stdout.write(`synchronized Suite version ${version}\n`);
