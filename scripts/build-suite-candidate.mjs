import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const version = fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();
const git = (...args) =>
  String(spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout ?? "").trim();
const revision = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain").length > 0;
if (process.env.TRACERA_FORMAL_CANDIDATE === "1" && dirty) {
  throw new Error("formal candidates require a clean immutable revision");
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
}
function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

run("pnpm", ["check:version"]);
run("pnpm", ["pack:candidate"]);
run("pnpm", ["agent:dist"]);
run("pnpm", ["native:candidate"]);
run("pnpm", ["artifacts:dist"]);
run("pnpm", ["docs:build"]);
run("pnpm", ["delivery:assemble"]);

const output = path.join(root, ".artifacts", "suite");
const stage = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-suite-"));
const entries = [];
function add(source, relative, details) {
  const target = path.join(stage, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  entries.push({
    ...details,
    file: relative,
    version,
    bytes: fs.statSync(target).size,
    sha256: sha256(target),
  });
}

try {
  const npmManifest = JSON.parse(
    fs.readFileSync(path.join(root, ".artifacts/sdk-tarballs/manifest.json"), "utf8"),
  );
  for (const item of npmManifest.packages) {
    add(
      path.join(root, ".artifacts/sdk-tarballs", item.file),
      `npm/${item.file}`,
      { kind: "npm", name: item.name },
    );
  }
  const agentManifest = JSON.parse(
    fs.readFileSync(path.join(root, ".artifacts/agent/manifest.json"), "utf8"),
  );
  for (const item of agentManifest.artifacts) {
    add(path.join(root, ".artifacts/agent", item.file), `agent/${item.file}`, {
      kind: "agent",
      name: "tracera-agent",
      platform: `${item.os}/${item.arch}`,
    });
    add(
      path.join(root, ".artifacts/agent", `${item.file}.sha256`),
      `agent/${item.file}.sha256`,
      { kind: "checksum", name: "tracera-agent", platform: `${item.os}/${item.arch}` },
    );
  }
  const nativeRoot = path.join(root, ".artifacts", "native", version);
  const nativeManifest = JSON.parse(fs.readFileSync(path.join(nativeRoot, "manifest.json"), "utf8"));
  for (const item of nativeManifest.artifacts) {
    const kind = item.file.startsWith("maven/") ? "maven" : "apple-source";
    add(path.join(nativeRoot, item.file), `native/${item.file}`, {
      kind,
      name: kind === "maven" ? "io.tracera:tracera-android" : "Tracera",
    });
  }
  const cliRoot = path.join(root, ".artifacts", "artifact-cli", version);
  for (const file of fs.readdirSync(cliRoot).sort()) {
    const platform = file.replace(/^tracera-artifacts-/u, "").replace(/\.exe$/u, "");
    add(path.join(cliRoot, file), `cli/${file}`, {
      kind: "artifact-cli",
      name: "tracera-artifacts",
      platform,
    });
  }
  const deliveryRoot = path.join(root, ".artifacts", "delivery");
  const deliveryManifest = JSON.parse(
    fs.readFileSync(path.join(deliveryRoot, "manifest.json"), "utf8"),
  );
  if (
    deliveryManifest.suiteVersion !== version ||
    deliveryManifest.sourceRevision !== revision ||
    deliveryManifest.sourceDirty !== dirty
  ) {
    throw new Error("delivery candidate identity mismatch");
  }
  for (const item of deliveryManifest.artifacts) {
    add(path.join(deliveryRoot, item.file), `delivery/${item.file}`, {
      kind: item.kind === "application-sdk" ? "delivery-sdk" : "delivery-agent",
      name: item.target,
      platform: item.platform,
      evidence: item.evidence,
      packageName: item.packageName,
      embeddedArtifact: item.embeddedArtifact,
      skillName: item.skillName,
    });
  }
  for (const [source, target] of [
    ["integrations/apple/upload-debug-artifacts.sh", "integrations/apple/upload-debug-artifacts.sh"],
    ["integrations/android/tracera-artifacts.gradle.kts", "integrations/android/tracera-artifacts.gradle.kts"],
  ]) {
    add(path.join(root, source), target, {
      kind: "build-integration",
      name: "tracera-artifacts",
    });
  }
  const docsArchive = path.join(stage, `tracera-sdk-docs-${version}.tar.gz`);
  run("tar", ["-C", "docs/.vitepress/dist", "-czf", docsArchive, "."]);
  entries.push({
    kind: "docs",
    name: "public-docs",
    file: path.basename(docsArchive),
    version,
    bytes: fs.statSync(docsArchive).size,
    sha256: sha256(docsArchive),
  });
  add(path.join(root, "LICENSE"), "LICENSE", { kind: "license", name: "suite" });
  add(path.join(root, "NOTICE"), "NOTICE", { kind: "notice", name: "suite" });

  const agentSource = fs.readFileSync(path.join(root, "agent/system/tracera.go"), "utf8");
  const manifest = {
    schemaVersion: 1,
    suiteVersion: version,
    sourceRepository: "https://github.com/M-cheng-web/tracera-sdk",
    sourceRevision: revision,
    sourceDirty: dirty,
    evidenceKind: dirty ? "local-candidate" : "revision-candidate",
    protocols: {
      applicationTelemetrySchema: 2,
      nativeDeliveryReceipt: 1,
      debugArtifactManifest: 2,
      browserPluginApi: 1,
      agentWire: /ProtocolVersion = "([^"]+)"/u.exec(agentSource)?.[1],
      agentUpstream: agentManifest.upstream,
    },
    artifacts: entries.sort((a, b) => a.file.localeCompare(b.file)),
  };
  fs.writeFileSync(path.join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const entry of entries) {
    if (sha256(path.join(stage, entry.file)) !== entry.sha256) {
      throw new Error(`suite artifact hash mismatch: ${entry.file}`);
    }
  }
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.renameSync(stage, output);
  run("node", ["scripts/verify-suite-candidate.mjs", output]);
  process.stdout.write(`${output}\n`);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
