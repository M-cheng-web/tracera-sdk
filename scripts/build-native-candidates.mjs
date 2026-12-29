import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ANDROID_NDK_VERSION,
  DOCKER_IMAGE,
  buildAndroidInDocker,
  verifyAarElfAlignment,
} from "./build-android-in-docker.mjs";

const root = path.resolve(import.meta.dirname, "..");
const version = (await readFile(path.join(root, "VERSION"), "utf8")).trim();
const output = path.join(root, ".artifacts", "native", version);
const stage = await mkdtemp(path.join(os.tmpdir(), "tracera-native-candidate-"));

function hasLocalAndroidNdk28() {
  try {
    execFileSync("java", ["-version"], { stdio: "ignore" });
  } catch {
    return false;
  }
  const sdkRoot = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || "";
  const ndkRoot =
    process.env.ANDROID_NDK_HOME ||
    (sdkRoot ? path.join(sdkRoot, "ndk", ANDROID_NDK_VERSION) : "");
  return Boolean(sdkRoot && fs.existsSync(sdkRoot) && ndkRoot && fs.existsSync(ndkRoot));
}

try {
  execFileSync("swift", ["test", "--package-path", "native/apple"], { cwd: root, stdio: "inherit" });
  execFileSync("swift", ["run", "--package-path", "native/apple", "tracera-apple-conformance", root], { cwd: root, stdio: "inherit" });
  execFileSync("swift", ["build", "--package-path", "consumers/apple-swift"], { cwd: root, stdio: "inherit" });
  execFileSync("swift", ["build", "--package-path", "consumers/apple-objc"], { cwd: root, stdio: "inherit" });
  execFileSync("node", ["scripts/test-apple-symbolication.mjs"], { cwd: root, stdio: "inherit" });
  const appleDerivedData = path.join(stage, "apple-ios-derived-data");
  execFileSync(
    "xcodebuild",
    [
      "-scheme",
      "Tracera",
      "-destination",
      "generic/platform=iOS Simulator",
      "-derivedDataPath",
      appleDerivedData,
      "CODE_SIGNING_ALLOWED=NO",
      "build",
    ],
    { cwd: path.join(root, "native/apple"), stdio: "inherit" },
  );
  await rm(appleDerivedData, { recursive: true, force: true });
  const appleStage = path.join(stage, "apple-source");
  await mkdir(appleStage, { recursive: true });
  for (const item of ["Package.swift", "Tracera.podspec", "README.md", "Sources"]) {
    await cp(path.join(root, "native", "apple", item), path.join(appleStage, item), { recursive: true });
  }
  // Remove repo-internal conformance executable and test targets from the customer-facing Package.swift
  // so Xcode local SwiftPM integration resolves cleanly without missing Tests/TraceraTests.
  await rm(path.join(appleStage, "Sources", "TraceraConformance"), { recursive: true, force: true });
  const stagedPackageSwift = path.join(appleStage, "Package.swift");
  const rawPackageSwift = await readFile(stagedPackageSwift, "utf8");
  const customerPackageSwift = rawPackageSwift
    .replace(/^\s*\.executable\(name:\s*"tracera-apple-conformance"[^\n]*\n/gmu, "")
    .replace(/^\s*\.executableTarget\(name:\s*"TraceraConformance"[^\n]*\n/gmu, "")
    .replace(/^\s*\.testTarget\(name:\s*"TraceraTests"[^\n]*\n/gmu, "");
  if (
    customerPackageSwift.includes("TraceraConformance") ||
    customerPackageSwift.includes("TraceraTests")
  ) {
    throw new Error("TRACERA_APPLE_DELIVERY_PACKAGE_SWIFT_SANITIZE_FAILED");
  }
  await writeFile(stagedPackageSwift, customerPackageSwift);
  // Explicitly copy and verify Apple Privacy Manifest (App Store mandatory resource)
  const privacyManifestSource = path.join(root, "native", "apple", "Sources", "Tracera", "PrivacyInfo.xcprivacy");
  const privacyManifestDest = path.join(appleStage, "Sources", "Tracera", "PrivacyInfo.xcprivacy");
  await cp(privacyManifestSource, privacyManifestDest);
  const privacyStat = await stat(privacyManifestDest);
  if (!privacyStat.isFile() || privacyStat.size < 1) {
    throw new Error("TRACERA_APPLE_PRIVACY_MANIFEST_MISSING");
  }
  const stagedPodspec = path.join(appleStage, "Tracera.podspec");
  await writeFile(
    stagedPodspec,
    (await readFile(stagedPodspec, "utf8")).replace("../../LICENSE", "LICENSE"),
  );
  await cp(path.join(root, "LICENSE"), path.join(appleStage, "LICENSE"));
  const appleNotice = path.join(root, "native", "apple", "NOTICE");
  await cp(fs.existsSync(appleNotice) ? appleNotice : path.join(root, "NOTICE"), path.join(appleStage, "NOTICE"));
  const appleApslLicense = path.join(root, "native", "apple", "LICENSE-APSL-2.0");
  if (fs.existsSync(appleApslLicense)) {
    await cp(appleApslLicense, path.join(appleStage, "LICENSE-APSL-2.0"));
  }
  const appleArchive = `tracera-apple-${version}.tar.gz`;
  execFileSync("tar", ["-C", appleStage, "-czf", path.join(stage, appleArchive), "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  await rm(appleStage, { recursive: true, force: true });

  const isolatedApple = path.join(stage, "isolated-apple");
  await mkdir(isolatedApple, { recursive: true });
  execFileSync("tar", ["-xzf", path.join(stage, appleArchive), "-C", isolatedApple]);
  execFileSync("swift", ["package", "describe"], {
    cwd: isolatedApple,
    stdio: "pipe",
  });
  execFileSync("swift", ["build"], {
    cwd: isolatedApple,
    stdio: "inherit",
  });
  await rm(path.join(isolatedApple, ".build"), { recursive: true, force: true });
  execFileSync("pod", ["lib", "lint", "Tracera.podspec", "--allow-warnings", "--skip-tests"], {
    cwd: isolatedApple,
    stdio: "inherit",
  });
  for (const [source, target] of [
    ["apple-swift", "isolated-consumer-swift"],
    ["apple-objc", "isolated-consumer-objc"],
  ]) {
    const consumer = path.join(stage, target);
    const consumerSource = path.join(root, "consumers", source);
    await cp(consumerSource, consumer, {
      recursive: true,
      filter(current) {
        return !path.relative(consumerSource, current).split(path.sep).includes(".build");
      },
    });
    const manifest = path.join(consumer, "Package.swift");
    await writeFile(
      manifest,
      (await readFile(manifest, "utf8")).replace(
        '.package(path: "../../native/apple")',
        '.package(name: "apple", path: "../isolated-apple")',
      ),
    );
    execFileSync("swift", ["build", "--package-path", consumer], { cwd: root, stdio: "inherit" });
    await rm(consumer, { recursive: true, force: true });
  }
  await rm(isolatedApple, { recursive: true, force: true });

  const useLocalAndroid = hasLocalAndroidNdk28();
  if (useLocalAndroid) {
    execFileSync(
      path.join(root, "native/android/gradlew"),
      ["-p", "native/android", "test", "publishReleasePublicationToLocalCandidateRepository", ":conformance:runConformance"],
      { cwd: root, stdio: "inherit" },
    );
    execFileSync("node", ["scripts/test-android-consumer-matrix.mjs"], { cwd: root, stdio: "inherit" });
    execFileSync("node", ["scripts/test-android-mapping.mjs"], { cwd: root, stdio: "inherit" });
    execFileSync("node", ["scripts/test-android-native-symbols.mjs"], { cwd: root, stdio: "inherit" });
    const aarPath = path.join(
      root,
      "native/android/tracera-android/build/candidate-repository/io/tracera/tracera-android",
      version,
      `tracera-android-${version}.aar`,
    );
    verifyAarElfAlignment(aarPath);
  } else {
    process.stdout.write(
      `Local Android SDK/NDK ${ANDROID_NDK_VERSION} not found; building Android candidate via Docker (${DOCKER_IMAGE})...\n`,
    );
    buildAndroidInDocker({ withConsumers: true });
    execFileSync("node", ["scripts/test-android-mapping.mjs"], { cwd: root, stdio: "inherit" });
  }

  const mavenSource = path.join(root, "native/android/tracera-android/build/candidate-repository/io/tracera/tracera-android", version);
  const mavenTarget = path.join(stage, "maven", "io", "tracera", "tracera-android", version);
  await mkdir(path.dirname(mavenTarget), { recursive: true });
  await cp(mavenSource, mavenTarget, { recursive: true });

  const isolatedAndroid = path.join(stage, "isolated-android-consumer");
  const androidConsumerSource = path.join(root, "consumers", "android");
  await cp(androidConsumerSource, isolatedAndroid, {
    recursive: true,
    filter(source) {
      const relative = path.relative(androidConsumerSource, source);
      return !relative.split(path.sep).some((part) =>
        [".gradle", ".kotlin", ".cxx", "build"].includes(part),
      );
    },
  });
  const isolatedSettings = path.join(isolatedAndroid, "settings.gradle.kts");
  await writeFile(
    isolatedSettings,
    (await readFile(isolatedSettings, "utf8")).replace(
      "../../native/android/tracera-android/build/candidate-repository",
      "../maven",
    ),
  );
  if (useLocalAndroid) {
    execFileSync(
      path.join(root, "native/android/gradlew"),
      ["-p", isolatedAndroid, "assembleDebug"],
      { cwd: root, stdio: "inherit" },
    );
  } else {
    const dockerArgs = [
      "run",
      "--rm",
      "--platform",
      "linux/amd64",
      "-v",
      `${root}:/workspace:ro`,
      "-v",
      `${stage}:/stage`,
      "-v",
      "tracera-android-gradle-cache:/root/.gradle",
      "-e",
      "GRADLE_OPTS=-Djdk.tls.client.protocols=TLSv1.2",
      "-w",
      "/stage/isolated-android-consumer",
    ];
    if (process.env.TRACERA_USE_CHINA_MAVEN_MIRRORS) {
      dockerArgs.push("-e", `TRACERA_USE_CHINA_MAVEN_MIRRORS=${process.env.TRACERA_USE_CHINA_MAVEN_MIRRORS}`);
    }
    dockerArgs.push(
      DOCKER_IMAGE,
      "/workspace/native/android/gradlew",
      "--no-daemon",
      "--no-watch-fs",
      "-p",
      "/stage/isolated-android-consumer",
      "assembleDebug",
    );
    execFileSync("docker", dockerArgs, { cwd: root, stdio: "inherit" });
  }
  await rm(isolatedAndroid, { recursive: true, force: true });

  const artifacts = [];
  async function inventory(directory, prefix = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = path.posix.join(prefix, entry.name);
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await inventory(full, relative);
      else {
        const bytes = await readFile(full);
        artifacts.push({ file: relative, bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") });
      }
    }
  }
  await inventory(stage);
  await writeFile(path.join(stage, "manifest.json"), `${JSON.stringify({ schemaVersion: 1, suiteVersion: version, artifacts: artifacts.sort((a, b) => a.file.localeCompare(b.file)) }, null, 2)}\n`);
  await rm(output, { recursive: true, force: true });
  await mkdir(path.dirname(output), { recursive: true });
  await rename(stage, output);
  process.stdout.write(`${output}\n`);
} catch (error) {
  await rm(stage, { recursive: true, force: true });
  throw error;
}
