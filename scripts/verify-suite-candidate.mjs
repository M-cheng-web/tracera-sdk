import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const directory = path.resolve(
  process.argv[2] ?? path.join(root, ".artifacts", "suite"),
);
const manifest = JSON.parse(
  fs.readFileSync(path.join(directory, "manifest.json"), "utf8"),
);
if (manifest.schemaVersion !== 1 || !manifest.suiteVersion) {
  throw new Error("suite manifest identity is invalid");
}
if (process.env.TRACERA_FORMAL_CANDIDATE === "1" && manifest.sourceDirty) {
  throw new Error("formal suite manifest cannot describe dirty source");
}

const expectedNpmPackageNames = new Set(
  fs
    .readdirSync(path.join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) =>
      JSON.parse(
        fs.readFileSync(
          path.join(root, "packages", entry.name, "package.json"),
          "utf8",
        ),
      ),
    )
    .filter((packageJson) => packageJson.private !== true)
    .map((packageJson) => packageJson.name),
);
const counts = new Map();
const artifactsByKindAndPlatform = new Map();
const npmPackageNames = new Set();
for (const artifact of manifest.artifacts) {
  const file = path.resolve(directory, artifact.file);
  if (!file.startsWith(`${directory}${path.sep}`) || !fs.statSync(file).isFile()) {
    throw new Error(`invalid suite artifact path: ${artifact.file}`);
  }
  const bytes = fs.readFileSync(file);
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (bytes.byteLength !== artifact.bytes || hash !== artifact.sha256) {
    throw new Error(`suite artifact evidence mismatch: ${artifact.file}`);
  }
  if (artifact.version !== manifest.suiteVersion) {
    throw new Error(`suite artifact version mismatch: ${artifact.file}`);
  }
  counts.set(artifact.kind, (counts.get(artifact.kind) ?? 0) + 1);
  artifactsByKindAndPlatform.set(
    `${artifact.kind}:${artifact.platform ?? ""}`,
    artifact,
  );

  if (artifact.kind === "npm") {
    const entries = execFileSync("tar", ["-tzf", file], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    const packageJson = JSON.parse(
      execFileSync("tar", ["-xOzf", file, "package/package.json"], {
        encoding: "utf8",
      }),
    );
    if (packageJson.version !== manifest.suiteVersion) {
      throw new Error(`npm tarball version mismatch: ${artifact.file}`);
    }
    if (
      packageJson.name !== artifact.name ||
      !expectedNpmPackageNames.has(packageJson.name) ||
      npmPackageNames.has(packageJson.name)
    ) {
      throw new Error(`unexpected or duplicate npm package: ${packageJson.name}`);
    }
    npmPackageNames.add(packageJson.name);
    const publicTargets = new Set();
    for (const field of ["main", "module", "types", "react-native"]) {
      if (typeof packageJson[field] === "string") publicTargets.add(packageJson[field]);
    }
    function collectExportTargets(value) {
      if (typeof value === "string") {
        publicTargets.add(value);
        return;
      }
      if (value && typeof value === "object") {
        for (const nested of Object.values(value)) collectExportTargets(nested);
      }
    }
    collectExportTargets(packageJson.exports);
    for (const target of publicTargets) {
      if (target.startsWith("./") && !entries.includes(`package/${target.slice(2)}`)) {
        throw new Error(`${artifact.file} publishes a missing entry: ${target}`);
      }
    }
    const unsafe = entries.find(
      (entry) => entry.startsWith("/") || entry.split("/").some((segment) => segment === ".."),
    );
    if (unsafe) throw new Error(`${artifact.file} contains unsafe path ${unsafe}`);
    if (entries.some((entry) => /^package\/(?:src|test|template|coverage)(?:\/|$)/u.test(entry))) {
      throw new Error(`${artifact.file} contains non-release source or reference files`);
    }
    const nativeBuildCache = entries.find((entry) =>
      /^package\/(?:android|ios)\/(?:build|\.gradle|\.cxx)(?:\/|$)/u.test(entry),
    );
    if (nativeBuildCache) {
      throw new Error(`${artifact.file} contains native build cache ${nativeBuildCache}`);
    }
  }
  if (artifact.kind === "agent") {
    const entries = execFileSync("tar", ["-tzf", file], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    for (const required of ["BUILD-MANIFEST.json", "DEPENDENCIES.json", "SHA256SUMS", "LICENSE", "NOTICE"]) {
      if (!entries.some((entry) => entry.endsWith(`/${required}`))) {
        throw new Error(`${artifact.file} is missing ${required}`);
      }
    }
    const unsafe = entries.find(
      (entry) =>
        entry.startsWith("/") ||
        entry.split("/").some((segment) => segment === ".."),
    );
    if (unsafe) throw new Error(`${artifact.file} contains unsafe path ${unsafe}`);
    const checksumEntry = entries.find((entry) =>
      entry.endsWith("/SHA256SUMS"),
    );
    const archiveRoot = checksumEntry.slice(0, -"SHA256SUMS".length);
    const checksumText = execFileSync(
      "tar",
      ["-xOzf", file, checksumEntry],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    const coveredEntries = new Set();
    for (const line of checksumText.trim().split("\n")) {
      const match = /^([a-f0-9]{64}) {2}([^\r\n]+)$/u.exec(line);
      if (!match) {
        throw new Error(`${artifact.file} contains invalid SHA256SUMS line`);
      }
      const relative = match[2];
      if (
        relative.startsWith("/") ||
        relative.split("/").some((segment) => segment === "..")
      ) {
        throw new Error(`${artifact.file} contains unsafe checksum path`);
      }
      const archiveEntry = `${archiveRoot}${relative}`;
      if (!entries.includes(archiveEntry) || coveredEntries.has(archiveEntry)) {
        throw new Error(`${artifact.file} checksum inventory is invalid`);
      }
      const entryBytes = execFileSync(
        "tar",
        ["-xOzf", file, archiveEntry],
        { encoding: null, maxBuffer: 64 * 1024 * 1024 },
      );
      if (createHash("sha256").update(entryBytes).digest("hex") !== match[1]) {
        throw new Error(`${artifact.file} internal checksum mismatch: ${relative}`);
      }
      coveredEntries.add(archiveEntry);
    }
    const unpackedFiles = entries.filter(
      (entry) => !entry.endsWith("/") && entry !== checksumEntry,
    );
    if (
      coveredEntries.size !== unpackedFiles.length ||
      unpackedFiles.some((entry) => !coveredEntries.has(entry))
    ) {
      throw new Error(`${artifact.file} SHA256SUMS is incomplete`);
    }
  }
  if (artifact.kind === "apple-source") {
    const entries = execFileSync("tar", ["-tzf", file], { encoding: "utf8" });
    const listed = entries.split("\n").filter(Boolean);
    const unsafe = listed.find(
      (entry) => entry.startsWith("/") || entry.split("/").some((segment) => segment === ".."),
    );
    if (unsafe) throw new Error(`${artifact.file} contains unsafe path ${unsafe}`);
    for (const required of ["Package.swift", "Tracera.podspec", "LICENSE", "NOTICE"]) {
      if (!listed.some((entry) => entry.endsWith(required))) {
        throw new Error(`${artifact.file} is missing ${required}`);
      }
    }
    const podspecEntry = listed.find((entry) => entry.endsWith("Tracera.podspec"));
    const podspec = execFileSync("tar", ["-xOzf", file, podspecEntry], { encoding: "utf8" });
    const podVersion = /spec\.version = "([^"]+)"/u.exec(podspec)?.[1];
    if (podVersion !== manifest.suiteVersion) {
      throw new Error(`${artifact.file} CocoaPods version mismatch`);
    }
  }
  if (artifact.kind === "delivery-sdk" || artifact.kind === "delivery-agent") {
    const entries = execFileSync("unzip", ["-Z1", file], { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean)
      .sort();
    if (
      entries.length !== 2 ||
      !entries.includes("SKILL.md") ||
      !entries.includes(artifact.embeddedArtifact) ||
      !artifact.skillName ||
      !artifact.evidence ||
      entries.some((entry) => entry.includes("/") || entry.includes(".."))
    ) {
      throw new Error(`delivery archive is invalid: ${artifact.file}`);
    }
    const skill = execFileSync("unzip", ["-p", file, "SKILL.md"], {
      encoding: "utf8",
    });
    if (!skill.includes(`name: ${artifact.skillName}\n`)) {
      throw new Error(`delivery Skill identity mismatch: ${artifact.file}`);
    }
  }
}

const missingNpmPackages = [...expectedNpmPackageNames].filter(
  (name) => !npmPackageNames.has(name),
);
if (missingNpmPackages.length > 0) {
  throw new Error(`missing npm packages: ${missingNpmPackages.join(", ")}`);
}

for (const artifact of manifest.artifacts) {
  if (artifact.kind !== "checksum") continue;
  const agent = artifactsByKindAndPlatform.get(`agent:${artifact.platform ?? ""}`);
  if (!agent) throw new Error(`checksum has no Agent artifact: ${artifact.file}`);
  const expected = `${agent.sha256}  ${path.basename(agent.file)}\n`;
  const actual = fs.readFileSync(path.join(directory, artifact.file), "utf8");
  if (actual !== expected) {
    throw new Error(`Agent outer checksum mismatch: ${artifact.file}`);
  }
}

for (const [kind, expected] of Object.entries({
  npm: expectedNpmPackageNames.size,
  agent: 4,
  checksum: 4,
  "apple-source": 1,
  "artifact-cli": 5,
  "build-integration": 2,
  "delivery-sdk": 6,
  "delivery-agent": 4,
  docs: 1,
  license: 1,
  notice: 1,
})) {
  if (counts.get(kind) !== expected) {
    throw new Error(`expected ${expected} ${kind} artifacts, found ${counts.get(kind) ?? 0}`);
  }
}
if ((counts.get("maven") ?? 0) < 3) {
  throw new Error(`expected Maven AAR, POM and metadata, found ${counts.get("maven") ?? 0}`);
}
process.stdout.write(
  `verified ${manifest.artifacts.length} Suite ${manifest.suiteVersion} artifacts in ${directory}\n`,
);
