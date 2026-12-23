import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeCandidateTarball } from "./deterministic-npm-tarball.mjs";
import { pnpm } from "./pnpm.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const suiteVersion = (
  await readFile(path.join(root, "VERSION"), "utf8")
).trim();
const output = path.resolve(
  process.env.TRACERA_SDK_PACK_OUTPUT ||
    path.join(root, ".artifacts", "sdk-tarballs"),
);
const names = [
  "protocol",
  "browser",
  "uniapp",
  "wechat-miniapp",
  "plugin-page-spy",
  "plugin-record-screen",
];
const stage = await import("node:fs/promises").then(({ mkdtemp }) =>
  mkdtemp(path.join(os.tmpdir(), "tracera-sdk-candidate-")),
);

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

try {
  execFileSync(...pnpm("build"), { cwd: root, stdio: "inherit" });
  const packages = [];
  for (const directory of names) {
    execFileSync(
      ...pnpm(
        "--dir",
        path.join(root, "packages", directory),
        "pack",
        "--pack-destination",
        stage,
      ),
      { cwd: root, stdio: "pipe" },
    );
  }
  for (const file of (await readdir(stage))
    .filter((entry) => entry.endsWith(".tgz"))
    .sort()) {
    const tarball = path.join(stage, file);
    await normalizeCandidateTarball(tarball);
    const bytes = await readFile(tarball);
    const manifest = JSON.parse(
      execFileSync(
        "tar",
        ["-xOzf", tarball, "package/package.json"],
        { encoding: "utf8" },
      ),
    );
    const entries = execFileSync("tar", ["-tzf", tarball], {
      encoding: "utf8",
    })
      .split(/\r?\n/u)
      .filter(Boolean);
    const nativeBuildCache = entries.find((entry) =>
      /^package\/(?:android|ios)\/(?:build|\.gradle|\.cxx)(?:\/|$)/u.test(entry),
    );
    if (nativeBuildCache) {
      throw new Error(`${file} contains native build cache ${nativeBuildCache}`);
    }
    packages.push({
      name: manifest.name,
      version: manifest.version,
      file,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  const files = [];
  for (const file of ["LICENSE", "NOTICE"]) {
    const bytes = await readFile(path.join(root, file));
    await writeFile(path.join(stage, file), bytes);
    files.push({
      file,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  if (
    packages.length !== names.length ||
    packages.some((item) => item.version !== suiteVersion)
  ) {
    throw new Error(
      `candidate must contain all ${names.length} synchronized ${suiteVersion} packages`,
    );
  }
  const sourceRevision = git("rev-parse", "HEAD");
  const sourceDirty = git("status", "--porcelain").length > 0;
  await writeFile(
    path.join(stage, "manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: 2,
        suiteVersion,
        sourceRepository: "https://github.com/M-cheng-web/tracera-sdk",
        sourceRevision,
        sourceDirty,
        packages,
        files,
      },
      null,
      2,
    )}\n`,
  );
  await rm(output, { recursive: true, force: true });
  await mkdir(path.dirname(output), { recursive: true });
  await rename(stage, output);
  console.log(
    `wrote ${packages.length} verified candidate tarballs to ${output}`,
  );
} catch (error) {
  await rm(stage, { recursive: true, force: true });
  throw error;
}
