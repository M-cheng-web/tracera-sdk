import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const sourceRoot = path.join(root, "agent/system");
const version = fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();
const source = fs.readFileSync(path.join(sourceRoot, "tracera.go"), "utf8");
const protocolVersion = /ProtocolVersion = "([^"]+)"/u.exec(source)?.[1];
if (!protocolVersion) throw new Error("AGENT_WIRE_PROTOCOL_VERSION_MISSING");

const targets = [
  ["linux", "amd64"],
  ["linux", "arm64"],
  ["darwin", "arm64"],
  ["windows", "amd64"],
];
const git = (...args) =>
  String(
    spawnSync("git", args, { cwd: root, encoding: "utf8" }).stdout ?? "",
  ).trim();
const revision = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain").length > 0;
const nativeGo = String(
  spawnSync("go", ["env", "GOVERSION"], { encoding: "utf8" }).stdout ?? "",
).trim() === "go1.27.5";
const output = path.join(root, ".artifacts", "agent");
fs.mkdirSync(path.dirname(output), { recursive: true });
const stage = fs.mkdtempSync(path.join(path.dirname(output), ".agent-stage-"));

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    env: nativeGo
      ? { ...process.env, TRACERA_AGENT_NATIVE_BUILD: "1" }
      : process.env,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed with ${result.status}`,
    );
  }
}
function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

try {
  const artifacts = [];
  for (const [os, arch] of targets) {
    run("sh", ["build/release.sh", version, os, arch], sourceRoot);
    const file = `tracera-agent-${version}-${os}-${arch}.tar.gz`;
    const sourceFile = path.join(sourceRoot, "dist", file);
    const targetFile = path.join(stage, file);
    fs.copyFileSync(sourceFile, targetFile);
    const hash = sha256(targetFile);
    fs.writeFileSync(path.join(stage, `${file}.sha256`), `${hash}  ${file}\n`);
    artifacts.push({
      file,
      os,
      arch,
      version,
      bytes: fs.statSync(targetFile).size,
      sha256: hash,
    });
  }
  for (const name of [
    "README.md",
    "LICENSE",
    "NOTICE",
    "SOURCE-MANIFEST.json",
  ]) {
    fs.copyFileSync(path.join(sourceRoot, name), path.join(stage, name));
  }
  const files = fs
    .readdirSync(stage)
    .sort()
    .map((file) => ({
      file,
      bytes: fs.statSync(path.join(stage, file)).size,
      sha256: sha256(path.join(stage, file)),
    }));
  const manifest = {
    schemaVersion: 2,
    product: "Tracera Agent",
    suiteVersion: version,
    goVersion: "go1.27.5",
    wireProtocolVersion: protocolVersion,
    upstream: JSON.parse(
      fs.readFileSync(path.join(sourceRoot, "SOURCE-MANIFEST.json"), "utf8"),
    ).version,
    sourceRepository: "https://github.com/M-cheng-web/tracera-sdk",
    sourceRevision: revision,
    sourceDirty: dirty,
    runtimeVerification: {
      windowsAmd64:
        "build-and-package-verified; Windows host acceptance pending",
    },
    artifacts,
    files,
  };
  fs.writeFileSync(
    path.join(stage, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  fs.rmSync(output, { recursive: true, force: true });
  fs.renameSync(stage, output);
  process.stdout.write(`${output}\n`);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
