import { mkdir, readFile, rm } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const version = (await readFile(path.join(root, "VERSION"), "utf8")).trim();
const output = path.join(root, ".artifacts", "artifact-cli", version);
const source = path.join(root, "cli", "artifacts");
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const nativeGo = spawnSync("go", ["env", "GOVERSION"], {
  encoding: "utf8",
}).stdout?.trim() === "go1.27.5";

const targets = [
  ["darwin", "arm64", "tracera-artifacts-darwin-arm64"],
  ["darwin", "amd64", "tracera-artifacts-darwin-amd64"],
  ["linux", "arm64", "tracera-artifacts-linux-arm64"],
  ["linux", "amd64", "tracera-artifacts-linux-amd64"],
  ["windows", "amd64", "tracera-artifacts-windows-amd64.exe"],
];

for (const [goos, goarch, name] of targets) {
  if (nativeGo) {
    await command(
      "go",
      ["build", "-trimpath", "-ldflags", "-s -w", "-o", path.join(output, name), "."],
      source,
      { ...process.env, GOOS: goos, GOARCH: goarch, CGO_ENABLED: "0" },
    );
  } else {
    await command("docker", [
      "run", "--rm",
      "-e", `GOOS=${goos}`,
      "-e", `GOARCH=${goarch}`,
      "-e", "CGO_ENABLED=0",
      "-v", "tracera-artifacts-go-mod:/go/pkg/mod",
      "-v", "tracera-artifacts-go-build:/root/.cache/go-build",
      "-v", `${source}:/src:ro`,
      "-v", `${output}:/out`,
      "-w", "/src",
      "golang:1.27.5-alpine3.25@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d",
      "go", "build", "-trimpath", "-ldflags", "-s -w", "-o", `/out/${name}`, ".",
    ]);
  }
}

async function command(executable, arguments_, cwd = root, env = process.env) {
  await new Promise((resolve, reject) => {
    const child = spawn(executable, arguments_, { cwd, env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`${executable} exited ${code}`)));
  });
}
