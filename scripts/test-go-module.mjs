import { spawnSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const moduleDirectory = process.argv[2];
const arguments_ = process.argv.slice(3);
if (!moduleDirectory || arguments_.length === 0) {
  throw new Error("usage: test-go-module.mjs <module-directory> <go arguments...>");
}
const moduleRoot = path.resolve(root, moduleDirectory);
if (!moduleRoot.startsWith(`${root}${path.sep}`)) {
  throw new Error("Go module must be inside the repository");
}

const version = spawnSync("go", ["env", "GOVERSION"], {
  encoding: "utf8",
}).stdout?.trim();
const requiresLinuxAgentRuntime =
  moduleDirectory === "agent/system" &&
  (arguments_[0] === "test" || arguments_[0] === "vet");
const useNative =
  version === "go1.27.5" &&
  (!requiresLinuxAgentRuntime || process.platform === "linux");
let result;
if (useNative) {
  result = spawnSync("go", arguments_, {
    cwd: moduleRoot,
    stdio: "inherit",
    env: process.env,
  });
} else {
  const cacheName = moduleDirectory === "agent/system"
    ? "agent"
    : moduleDirectory === "cli/artifacts"
      ? "artifacts"
      : moduleDirectory.replaceAll(/[^A-Za-z0-9]+/gu, "-");
  result = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `tracera-${cacheName}-go-mod:/go/pkg/mod`,
      "-v",
      `tracera-${cacheName}-go-build:/root/.cache/go-build`,
      "-v",
      `${moduleRoot}:/src`,
      "-w",
      "/src",
      "golang:1.27.5-alpine3.25@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d",
      "go",
      ...arguments_,
    ],
    { cwd: root, stdio: "inherit", env: process.env },
  );
}
if (result.error) throw result.error;
if (result.status !== 0) {
  throw new Error(`Go command failed with ${result.status}`);
}
