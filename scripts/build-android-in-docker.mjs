import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DOCKER_IMAGE = "tracera-android-ndk28-builder:r28";
export const ANDROID_NDK_VERSION = "28.0.13004108";
export const REQUIRED_ABIS = ["arm64-v8a", "armeabi-v7a", "x86", "x86_64"];
export const MIN_PAGE_ALIGNMENT = 16384; // 0x4000 (16KB)

const root = path.resolve(import.meta.dirname, "..");

const DOCKERFILE = `FROM --platform=linux/amd64 eclipse-temurin:17-jdk-jammy

ENV DEBIAN_FRONTEND=noninteractive \\
    ANDROID_HOME=/opt/android-sdk \\
    ANDROID_SDK_ROOT=/opt/android-sdk \\
    ANDROID_NDK_HOME=/opt/android-sdk/ndk/${ANDROID_NDK_VERSION} \\
    PATH=/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \\
      ca-certificates \\
      curl \\
      unzip \\
      git \\
      file \\
      binutils \\
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/android-sdk/cmdline-tools \\
    && curl -fsSL -o /tmp/cmdline-tools.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip \\
    && unzip -q /tmp/cmdline-tools.zip -d /opt/android-sdk/cmdline-tools \\
    && mv /opt/android-sdk/cmdline-tools/cmdline-tools /opt/android-sdk/cmdline-tools/latest \\
    && rm -f /tmp/cmdline-tools.zip

RUN yes | sdkmanager --licenses >/dev/null || true
RUN sdkmanager \\
      "platform-tools" \\
      "platforms;android-35" \\
      "build-tools;35.0.0" \\
      "cmake;3.22.1" \\
      "ndk;${ANDROID_NDK_VERSION}"

WORKDIR /workspace
`;

export function parseElfLoadAlignments(buffer, label = "elf") {
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) {
    throw new Error(`TRACERA_ELF_TOO_SMALL:${label}`);
  }
  if (
    buffer[0] !== 0x7f ||
    buffer[1] !== 0x45 ||
    buffer[2] !== 0x4c ||
    buffer[3] !== 0x46
  ) {
    throw new Error(`TRACERA_ELF_MAGIC_INVALID:${label}`);
  }
  const eiClass = buffer[4]; // 1 = ELF32, 2 = ELF64
  const eiData = buffer[5]; // 1 = little-endian, 2 = big-endian
  if ((eiClass !== 1 && eiClass !== 2) || (eiData !== 1 && eiData !== 2)) {
    throw new Error(`TRACERA_ELF_HEADER_UNSUPPORTED:${label}:class=${eiClass}:data=${eiData}`);
  }
  const le = eiData === 1;
  const readU16 = (offset) => (le ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset));
  const readU32 = (offset) => (le ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset));
  const readU64 = (offset) =>
    Number(le ? buffer.readBigUInt64LE(offset) : buffer.readBigUInt64BE(offset));

  const phoff = eiClass === 2 ? readU64(32) : readU32(28);
  const phentsize = eiClass === 2 ? readU16(54) : readU16(42);
  const phnum = eiClass === 2 ? readU16(56) : readU16(44);
  const expectedMinEntSize = eiClass === 2 ? 56 : 32;
  if (phnum === 0 || phentsize < expectedMinEntSize || phoff + phentsize * phnum > buffer.length) {
    throw new Error(`TRACERA_ELF_PHDR_INVALID:${label}`);
  }

  const alignments = [];
  for (let i = 0; i < phnum; i += 1) {
    const off = phoff + i * phentsize;
    const pType = readU32(off);
    if (pType === 1) {
      // PT_LOAD
      const pAlign = eiClass === 2 ? readU64(off + 48) : readU32(off + 28);
      alignments.push(pAlign);
    }
  }
  if (alignments.length === 0) {
    throw new Error(`TRACERA_ELF_NO_PT_LOAD:${label}`);
  }
  return {
    elfClass: eiClass === 2 ? "ELF64" : "ELF32",
    loadAlignments: alignments,
    minAlign: Math.min(...alignments),
  };
}

export function verifyAarElfAlignment(aarPath) {
  if (!fs.existsSync(aarPath)) {
    throw new Error(`TRACERA_AAR_MISSING:${aarPath}`);
  }
  const entries = String(execFileSync("unzip", ["-Z1", aarPath], { encoding: "utf8" }))
    .trim()
    .split("\n")
    .filter(Boolean);

  const report = [];
  for (const abi of REQUIRED_ABIS) {
    const entry = `jni/${abi}/libtracera_crash.so`;
    if (!entries.includes(entry)) {
      throw new Error(`TRACERA_AAR_ABI_MISSING:${aarPath}:${entry}`);
    }
    const soBytes = execFileSync("unzip", ["-p", aarPath, entry], {
      maxBuffer: 64 * 1024 * 1024,
    });
    const parsed = parseElfLoadAlignments(soBytes, entry);
    if (parsed.minAlign < MIN_PAGE_ALIGNMENT) {
      throw new Error(
        `TRACERA_ELF_16KB_ALIGNMENT_FAILED:${entry}:minAlign=${parsed.minAlign}:alignments=${parsed.loadAlignments.join(",")}`,
      );
    }
    report.push({
      abi,
      entry,
      bytes: soBytes.length,
      elfClass: parsed.elfClass,
      loadAlignments: parsed.loadAlignments,
      minAlign: parsed.minAlign,
    });
  }
  return report;
}

function ensureDockerImage(rebuild = false) {
  if (!rebuild) {
    try {
      execFileSync("docker", ["image", "inspect", DOCKER_IMAGE], { stdio: "ignore" });
      return;
    } catch {
      // Image not cached locally yet; build it below.
    }
  }
  const contextDir = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-android-ndk28-docker-"));
  try {
    fs.writeFileSync(path.join(contextDir, "Dockerfile"), DOCKERFILE, "utf8");
    process.stdout.write(`Building ${DOCKER_IMAGE} (linux/amd64 with NDK ${ANDROID_NDK_VERSION})...\n`);
    execFileSync(
      "docker",
      ["build", "--platform", "linux/amd64", "-t", DOCKER_IMAGE, contextDir],
      { stdio: "inherit" },
    );
  } finally {
    fs.rmSync(contextDir, { recursive: true, force: true });
  }
}

function runInDocker(shellCommand) {
  const args = [
    "run",
    "--rm",
    "--platform",
    "linux/amd64",
    "-v",
    `${root}:/workspace`,
    "-v",
    "tracera-android-gradle-cache:/root/.gradle",
    "-v",
    "tracera-android-m2-cache:/root/.m2",
    "-e",
    "GRADLE_OPTS=-Djdk.tls.client.protocols=TLSv1.2",
    "-w",
    "/workspace/native/android",
  ];
  if (process.env.TRACERA_USE_CHINA_MAVEN_MIRRORS) {
    args.push("-e", `TRACERA_USE_CHINA_MAVEN_MIRRORS=${process.env.TRACERA_USE_CHINA_MAVEN_MIRRORS}`);
  }
  args.push(DOCKER_IMAGE, "bash", "-lc", shellCommand);
  execFileSync("docker", args, { cwd: root, stdio: "inherit" });
}

function verifyNativeSymbolsInDocker() {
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

  const cmd = [
    "set -eu",
    `NDK_BIN="/opt/android-sdk/ndk/${ANDROID_NDK_VERSION}/toolchains/llvm/prebuilt/linux-x86_64/bin"`,
    `LIB=$(ls -t /workspace/native/android/tracera-android/build/intermediates/cxx/RelWithDebInfo/*/obj/arm64-v8a/libtracera_crash.so | head -n 1)`,
    `SYMS=$("$NDK_BIN/llvm-nm" -n "$LIB")`,
    `ADDR=$(awk '/ ${marker}$/ { print $1; exit }' <<< "$SYMS")`,
    `test -n "$ADDR"`,
    `OUT=$("$NDK_BIN/llvm-dwarfdump" --lookup="0x$ADDR" "$LIB")`,
    `grep -q "${marker}" <<< "$OUT"`,
    `grep -q "tracera_crash.cpp" <<< "$OUT"`,
    `grep -q "line ${expectedLine}" <<< "$OUT"`,
    `echo "verified Android native symbols restore ${marker} to tracera_crash.cpp:${expectedLine} (in Docker NDK r28)"`,
  ].join("\n");
  runInDocker(cmd);
}

export function buildAndroidInDocker({
  rebuildImage = false,
  withConsumers = false,
  skipNativeSymbolsCheck = false,
} = {}) {
  const version = fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();
  ensureDockerImage(rebuildImage);

  const gradleCommands = [
    "set -euo pipefail",
    'if [ -d /workspace/native/android/tracera-android/.cxx ] && grep -rq "/Users/" /workspace/native/android/tracera-android/.cxx 2>/dev/null; then rm -rf /workspace/native/android/tracera-android/.cxx; fi',
    "./gradlew --no-daemon --no-watch-fs :tracera-android:testReleaseUnitTest :tracera-android:publishReleasePublicationToLocalCandidateRepository :conformance:runConformance",
  ];
  if (withConsumers) {
    gradleCommands.push(
      "./gradlew --no-daemon --no-watch-fs -p /workspace/consumers/android :app:assembleDebug :app:assembleRelease :core-app:assembleDebug :core-app:assembleRelease",
    );
  }
  runInDocker(gradleCommands.join("\n"));

  if (!skipNativeSymbolsCheck) {
    verifyNativeSymbolsInDocker();
  }

  const aarPath = path.join(
    root,
    "native/android/tracera-android/build/candidate-repository/io/tracera/tracera-android",
    version,
    `tracera-android-${version}.aar`,
  );
  const alignmentReport = verifyAarElfAlignment(aarPath);
  for (const item of alignmentReport) {
    const hexAligns = item.loadAlignments.map((n) => `0x${n.toString(16)}`).join(", ");
    process.stdout.write(
      `verified 16KB ELF alignment: ${item.entry} (${item.elfClass}, ${item.bytes} bytes, PT_LOAD p_align=[${hexAligns}])\n`,
    );
  }
  return { aarPath, alignmentReport };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const flags = new Set(process.argv.slice(2));
  buildAndroidInDocker({
    rebuildImage: flags.has("--rebuild-image"),
    withConsumers: flags.has("--with-consumers"),
    skipNativeSymbolsCheck: flags.has("--skip-symbols"),
  });
}
