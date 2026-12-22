import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = readFileSync(path.join(root, "VERSION"), "utf8").trim();
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) {
  throw new Error("VERSION must contain one semantic Suite version");
}
for (const sibling of ["tracera", "tracera-release"]) {
  const siblingRoot = path.resolve(root, "..", sibling);
  if (!existsSync(siblingRoot)) continue;
  if (!statSync(siblingRoot).isDirectory()) {
    throw new Error(`Sibling release-train path is not a directory: ${sibling}`);
  }
  const siblingVersionFile = path.join(siblingRoot, "VERSION");
  if (!existsSync(siblingVersionFile)) {
    throw new Error(`${sibling} VERSION is missing`);
  }
  const siblingVersion = readFileSync(siblingVersionFile, "utf8").trim();
  if (siblingVersion !== version) {
    throw new Error(
      `${sibling} version ${siblingVersion || "missing"} does not equal ${version}`,
    );
  }
}

const packageDirectories = [
  "protocol",
  "browser",
  "uniapp",
  "wechat-miniapp",
  "plugin-page-spy",
  "plugin-record-screen",
];
const manifests = [
  ["root", path.join(root, "package.json")],
  ...readdirSync(path.join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => [
      entry.name,
      path.join(root, "packages", entry.name, "package.json"),
    ]),
];
for (const [name, manifestPath] of manifests) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.version !== version) {
    throw new Error(`${name} version ${manifest.version} does not equal ${version}`);
  }
}

const agentSource = readFileSync(
  path.join(root, "agent/system/tracera.go"),
  "utf8",
);
const agentVersion = /var Version = "([^"]+)"/u.exec(agentSource)?.[1];
if (agentVersion !== version) {
  throw new Error(`Agent default version ${agentVersion} does not equal ${version}`);
}
const sdkVersion = /SDK_VERSION = "([^"]+)"/u.exec(
  readFileSync(path.join(root, "packages/internal-core/src/index.ts"), "utf8"),
)?.[1];
if (sdkVersion !== version) {
  throw new Error(`SDK runtime version ${sdkVersion} does not equal ${version}`);
}
if (!/ProtocolVersion = "\d+\.\d+\.\d+"/u.test(agentSource)) {
  throw new Error("Agent wire protocol version is missing");
}
const nativeVersionSources = [
  ["Apple SDK", path.join(root, "native/apple/Sources/Tracera/Client.swift"), /TRACERA_APPLE_SDK_VERSION = "([^"]+)"/u],
  ["CocoaPods", path.join(root, "native/apple/Tracera.podspec"), /spec\.version = "([^"]+)"/u],
  ["Android Maven", path.join(root, "native/android/tracera-android/build.gradle.kts"), /version = "([^"]+)"/u],
  ["Android binary", path.join(root, "native/android/tracera-android/build.gradle.kts"), /TRACERA_SDK_VERSION[^\n]*\\"([^\\]+)\\"/u],
  ["Android runtime", path.join(root, "native/android/tracera-android/src/main/java/io/tracera/sdk/TraceraClient.kt"), /const val VERSION = "([^"]+)"/u],
  ["Artifact CLI", path.join(root, "cli/artifacts/main.go"), /const version = "([^"]+)"/u],
];
for (const [name, filename, pattern] of nativeVersionSources) {
  const value = pattern.exec(readFileSync(filename, "utf8"))?.[1];
  if (value !== version) throw new Error(`${name} version ${value} does not equal ${version}`);
}
for (const [name, filename] of [
  ["Android consumer", path.join(root, "consumers/android/app/build.gradle.kts")],
  ["Android core-only consumer", path.join(root, "consumers/android/core-app/build.gradle.kts")],
]) {
  const value = /io\.tracera:tracera-android:([0-9A-Za-z.-]+)/u.exec(
    readFileSync(filename, "utf8"),
  )?.[1];
  if (value !== version) throw new Error(`${name} dependency ${value} does not equal ${version}`);
}

process.stdout.write(
  `verified Suite ${version} across ${packageDirectories.length} npm packages, Apple, Android, CLI and tracera-agent\n`,
);
