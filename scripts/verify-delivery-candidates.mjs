import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyAarElfAlignment } from "./build-android-in-docker.mjs";

const root = path.resolve(import.meta.dirname, "..");
const directory = path.resolve(
  process.argv[2] || path.join(root, ".artifacts", "delivery"),
);
const manifest = JSON.parse(
  fs.readFileSync(path.join(directory, "manifest.json"), "utf8"),
);
if (
  manifest.schemaVersion !== 1 ||
  manifest.suiteVersion !== fs.readFileSync(path.join(root, "VERSION"), "utf8").trim() ||
  !Array.isArray(manifest.artifacts) ||
  manifest.artifacts.length < 2
) {
  throw new Error("TRACERA_DELIVERY_MANIFEST_INVALID");
}

const files = new Set();
const targets = new Set();

function installedPackageDirectory(project, packageName) {
  return path.join(project, "node_modules", ...packageName.split("/"));
}

function requiredSkillMarkers(artifact) {
  if (artifact.kind === "system-agent") {
    return [
      "--allow-insecure-http",
      "--ca-cert",
      "--proxy-url",
      "profile.json",
      "X-Tracera-Allow-Insecure-Http",
      "127.0.0.0/8",
      "unsupported_action",
      artifact.target.startsWith("windows-") ? "-AccessKeyFile" : "--access-key-stdin",
    ];
  }
  const common = [
    "collect-verify",
    "TRACERA_SYMBOL_KEY",
    "wechat_miniapp",
    "wechat_minigame",
    "ios",
    "android",
  ];
  switch (artifact.target) {
    case "browser":
      return [
        ...common,
        "createTracera",
        "React",
        "Vue",
        "Next.js",
        "Nuxt",
        "tracera-sourcemaps.mjs",
        "traceraViteSourceMapsPlugin",
        "SRI",
      ];
    case "wechat-miniapp":
      return [
        ...common,
        "createTraceraWeChatMiniApp",
        "wrapRequest",
        "tracera-sourcemaps.mjs",
      ];
    case "wechat-minigame":
      return [
        ...common,
        "createTraceraWeChatMiniGame",
        "wrapRequest",
        "tracera-sourcemaps.mjs",
      ];
    case "ios":
      return [
        ...common,
        "TraceraClient",
        "PrivacyInfo.xcprivacy",
        "upload-debug-artifacts.sh",
        "binaryImages",
      ];
    case "android":
      return [
        ...common,
        "TraceraClient.start",
        "16KB",
        "max-page-size=16384",
        "useLegacyPackaging = false",
        "tracera-artifacts.gradle.kts",
        "mappingId",
      ];
    default:
      return common;
  }
}

function verifyOfflineConsumer(embedded, artifact, packageJson) {
  const project = fs.mkdtempSync(
    path.join(os.tmpdir(), `tracera-${artifact.target}-consumer-`),
  );
  try {
    fs.writeFileSync(
      path.join(project, "package.json"),
      `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`,
    );
    execFileSync(
      "npm",
      [
        "install",
        "--offline",
        "--ignore-scripts",
        "--legacy-peer-deps",
        "--no-audit",
        "--no-fund",
        embedded,
      ],
      { cwd: project, encoding: "utf8", stdio: "pipe" },
    );
    const installedRoot = installedPackageDirectory(project, artifact.packageName);
    const installedManifest = JSON.parse(
      fs.readFileSync(path.join(installedRoot, "package.json"), "utf8"),
    );
    if (
      installedManifest.name !== packageJson.name ||
      installedManifest.version !== packageJson.version
    ) {
      throw new Error(
        `TRACERA_DELIVERY_OFFLINE_INSTALL_IDENTITY_INVALID:${artifact.file}`,
      );
    }
    const bundledTool = path.join(installedRoot, "tools", "tracera-sourcemaps.mjs");
    if (!fs.existsSync(bundledTool)) {
      throw new Error(
        `TRACERA_DELIVERY_OFFLINE_SOURCEMAPS_TOOL_MISSING:${artifact.file}`,
      );
    }
    const bundledCli = path.join(installedRoot, "tools", "tracera-cli.mjs");
    if (!fs.existsSync(bundledCli)) {
      throw new Error(
        `TRACERA_DELIVERY_OFFLINE_CLI_TOOL_MISSING:${artifact.file}`,
      );
    }
    for (const dependency of packageJson.bundledDependencies || []) {
      const dependencyManifest = path.join(
        installedPackageDirectory(installedRoot, dependency),
        "package.json",
      );
      if (!fs.existsSync(dependencyManifest)) {
        throw new Error(
          `TRACERA_DELIVERY_OFFLINE_DEPENDENCY_MISSING:${artifact.file}:${dependency}`,
        );
      }
    }
    if (artifact.target === "browser") {
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "--eval",
          [
            `await import(${JSON.stringify(artifact.packageName)});`,
            `await import(${JSON.stringify(`${artifact.packageName}/sourcemaps`)});`,
            // The plugins need a page, so only their documented paths are resolved.
            `import.meta.resolve(${JSON.stringify(`${artifact.packageName}/page-spy`)});`,
            `import.meta.resolve(${JSON.stringify(`${artifact.packageName}/record-screen`)});`,
          ].join("\n"),
        ],
        { cwd: project, encoding: "utf8", stdio: "pipe" },
      );
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}

for (const artifact of manifest.artifacts) {
  if (
    !new Set(["application-sdk", "system-agent"]).has(artifact.kind) ||
    !artifact.target ||
    !artifact.skillName ||
    !artifact.embeddedArtifact ||
    !/^[a-f0-9]{64}$/u.test(artifact.sha256 || "") ||
    !Number.isSafeInteger(artifact.bytes) ||
    artifact.bytes < 1 ||
    files.has(artifact.file) ||
    targets.has(`${artifact.kind}:${artifact.target}`)
  ) {
    throw new Error("TRACERA_DELIVERY_ARTIFACT_IDENTITY_INVALID");
  }
  files.add(artifact.file);
  targets.add(`${artifact.kind}:${artifact.target}`);
  const file = path.resolve(directory, artifact.file);
  if (
    !file.startsWith(`${directory}${path.sep}`) ||
    !fs.statSync(file).isFile() ||
    fs.statSync(file).size >= 2 * 1024 * 1024 * 1024
  ) {
    throw new Error(`TRACERA_DELIVERY_ARTIFACT_PATH_INVALID:${artifact.file}`);
  }
  const bytes = fs.readFileSync(file);
  if (
    bytes.byteLength !== artifact.bytes ||
    createHash("sha256").update(bytes).digest("hex") !== artifact.sha256
  ) {
    throw new Error(`TRACERA_DELIVERY_ARTIFACT_HASH_INVALID:${artifact.file}`);
  }
  const entries = String(
    execFileSync("unzip", ["-Z1", file], { encoding: "utf8" }),
  )
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();
  if (
    entries.length !== 2 ||
    !entries.includes("SKILL.md") ||
    !entries.includes(artifact.embeddedArtifact) ||
    entries.some((entry) => entry.includes("/") || entry.includes(".."))
  ) {
    throw new Error(`TRACERA_DELIVERY_ZIP_CONTENT_INVALID:${artifact.file}`);
  }
  const skill = String(
    execFileSync("unzip", ["-p", file, "SKILL.md"], { encoding: "utf8" }),
  );
  if (
    !skill.startsWith("---\n") ||
    !skill.includes(`name: ${artifact.skillName}\n`) ||
    !skill.includes(`\`${artifact.embeddedArtifact}\``) ||
    !skill.includes("用户明确批准")
  ) {
    throw new Error(`TRACERA_DELIVERY_SKILL_INVALID:${artifact.file}`);
  }
  for (const marker of requiredSkillMarkers(artifact)) {
    if (!skill.includes(marker)) {
      throw new Error(
        `TRACERA_DELIVERY_SKILL_MARKER_MISSING:${artifact.file}:${marker}`,
      );
    }
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-delivery-verify-"));
  try {
    execFileSync("unzip", ["-q", file, artifact.embeddedArtifact, "-d", temporary]);
    const embedded = path.join(temporary, artifact.embeddedArtifact);
    if (!fs.statSync(embedded).isFile() || fs.statSync(embedded).size < 1) {
      throw new Error(`TRACERA_DELIVERY_EMBEDDED_ARTIFACT_INVALID:${artifact.file}`);
    }
    if (embedded.endsWith(".tgz") || embedded.endsWith(".tar.gz")) {
      const allEntries = String(execFileSync("tar", ["-tzf", embedded], { encoding: "utf8" }))
        .trim()
        .split("\n")
        .filter(Boolean);
      const appleDouble = allEntries.find((entry) => path.posix.basename(entry).startsWith("._"));
      if (appleDouble) {
        throw new Error(`TRACERA_DELIVERY_APPLEDOUBLE_POLLUTION:${artifact.file}:${appleDouble}`);
      }
    }
    if (artifact.packageName) {
      const packageJson = JSON.parse(
        String(
          execFileSync("tar", ["-xOzf", embedded, "package/package.json"], {
            encoding: "utf8",
          }),
        ),
      );
      if (
        packageJson.name !== artifact.packageName ||
        packageJson.version !== manifest.suiteVersion
      ) {
        throw new Error(`TRACERA_DELIVERY_PACKAGE_IDENTITY_INVALID:${artifact.file}`);
      }
      if (
        packageJson.traceraDelivery?.target !== artifact.target ||
        packageJson.traceraDelivery?.suiteVersion !== manifest.suiteVersion ||
        !Array.isArray(packageJson.bundledDependencies)
      ) {
        throw new Error(`TRACERA_DELIVERY_PACKAGE_METADATA_INVALID:${artifact.file}`);
      }
      try {
        execFileSync(
          "tar",
          ["-tzf", embedded, "package/tools/tracera-sourcemaps.mjs"],
          { stdio: "ignore" },
        );
      } catch {
        throw new Error(
          `TRACERA_DELIVERY_SOURCEMAPS_TOOL_MISSING:${artifact.file}`,
        );
      }
      for (const dependency of packageJson.bundledDependencies) {
        const entry = `package/node_modules/${dependency}/package.json`;
        try {
          execFileSync("tar", ["-tzf", embedded, entry], { stdio: "ignore" });
        } catch {
          throw new Error(
            `TRACERA_DELIVERY_BUNDLED_DEPENDENCY_MISSING:${artifact.file}:${dependency}`,
          );
        }
      }
      verifyOfflineConsumer(embedded, artifact, packageJson);
    } else if (artifact.kind === "application-sdk" && artifact.target === "ios") {
      const tarEntries = String(execFileSync("tar", ["-tzf", embedded], { encoding: "utf8" }))
        .trim()
        .split("\n")
        .filter(Boolean);
      const requiredIosSuffixes = [
        "/Sources/Tracera/PrivacyInfo.xcprivacy",
        "/Sources/CTraceraCrash/KSCrash/Monitors/KSCrashMonitor_MachException.c",
        "/Sources/CTraceraCrash/KSCrash/Monitors/KSCrashMonitor_Signal.c",
        "/Sources/CTraceraCrash/KSCrash/Monitors/KSCrashMonitor_NSException.m",
        "/Sources/CTraceraCrash/KSCrash/RecordingCore/KSBinaryImageCache.c",
        "/Sources/CTraceraCrash/KSCrash/RecordingCore/Unwind/KSStackCursor_Unwind.c",
        "/NOTICE",
        "/LICENSE-APSL-2.0",
      ];
      for (const suffix of requiredIosSuffixes) {
        if (!tarEntries.some((entry) => entry.endsWith(suffix))) {
          throw new Error(
            `TRACERA_DELIVERY_IOS_REQUIRED_FILE_MISSING:${artifact.file}:${suffix}`,
          );
        }
      }
      const privacyEntry = tarEntries.find((entry) =>
        entry.endsWith("/Sources/Tracera/PrivacyInfo.xcprivacy"),
      );
      const privacyText = String(
        execFileSync("tar", ["-xOzf", embedded, privacyEntry], { encoding: "utf8" }),
      );
      if (!privacyText.includes("<plist") || !privacyText.includes("NSPrivacyAccessedAPITypes")) {
        throw new Error(`TRACERA_DELIVERY_IOS_PRIVACY_MANIFEST_INVALID:${artifact.file}`);
      }
      const noticeEntry = tarEntries.find((entry) => entry.endsWith("/NOTICE"));
      const noticeText = String(
        execFileSync("tar", ["-xOzf", embedded, noticeEntry], { encoding: "utf8" }),
      );
      if (!noticeText.includes("KSCrash") || !noticeText.includes("MIT License")) {
        throw new Error(`TRACERA_DELIVERY_IOS_NOTICE_INVALID:${artifact.file}`);
      }
      process.stdout.write(
        `verified iOS delivery ${artifact.file}: PrivacyInfo.xcprivacy + vendored KSCrash core + MIT NOTICE\n`,
      );
    } else if (artifact.kind === "application-sdk" && artifact.target === "android") {
      const tarEntries = String(execFileSync("tar", ["-tzf", embedded], { encoding: "utf8" }))
        .trim()
        .split("\n")
        .filter(Boolean);
      const aarSuffix = `/maven/io/tracera/tracera-android/${manifest.suiteVersion}/tracera-android-${manifest.suiteVersion}.aar`;
      const aarEntry = tarEntries.find((entry) => entry.endsWith(aarSuffix));
      if (!aarEntry) {
        throw new Error(`TRACERA_DELIVERY_ANDROID_AAR_MISSING:${artifact.file}:${aarSuffix}`);
      }
      const noticeEntry = tarEntries.find((entry) => entry.endsWith("/NOTICE"));
      if (!noticeEntry) {
        throw new Error(`TRACERA_DELIVERY_ANDROID_NOTICE_MISSING:${artifact.file}`);
      }
      const noticeText = String(
        execFileSync("tar", ["-xOzf", embedded, noticeEntry], { encoding: "utf8" }),
      );
      if (!noticeText.includes("xCrash") || !noticeText.includes("MIT License")) {
        throw new Error(`TRACERA_DELIVERY_ANDROID_NOTICE_INVALID:${artifact.file}`);
      }
      const aarExtractDir = path.join(temporary, "android-aar");
      fs.mkdirSync(aarExtractDir, { recursive: true });
      execFileSync("tar", ["-xzf", embedded, "-C", aarExtractDir, aarEntry]);
      const aarPath = path.join(aarExtractDir, aarEntry);
      const alignmentReport = verifyAarElfAlignment(aarPath);
      const summary = alignmentReport
        .map(
          (item) =>
            `${item.abi}:${item.elfClass}:min=0x${item.minAlign.toString(16)}`,
        )
        .join(", ");
      process.stdout.write(
        `verified Android delivery ${artifact.file}: ${path.basename(aarPath)} (${summary}) + MIT NOTICE\n`,
      );
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

const requiredTargets = [
  "application-sdk:browser",
  "application-sdk:wechat-miniapp",
  "application-sdk:wechat-minigame",
  "application-sdk:ios",
  "application-sdk:android",
  "system-agent:linux-amd64",
  "system-agent:linux-arm64",
  "system-agent:darwin-arm64",
  "system-agent:windows-amd64",
];
if (
  manifest.artifacts.length !== requiredTargets.length ||
  targets.size !== requiredTargets.length
) {
  throw new Error("TRACERA_DELIVERY_TARGET_SET_INVALID");
}
for (const required of requiredTargets) {
  if (!targets.has(required)) {
    throw new Error(`TRACERA_DELIVERY_REQUIRED_TARGET_MISSING:${required}`);
  }
}

process.stdout.write(
  `verified ${manifest.artifacts.length} target delivery artifacts in ${directory}\n`,
);
