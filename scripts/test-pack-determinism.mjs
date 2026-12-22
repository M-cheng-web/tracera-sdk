import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporaryRoot = await mkdtemp(
  path.join(os.tmpdir(), "tracera-sdk-pack-determinism-"),
);

async function inventory(directory) {
  const result = [];
  for (const file of (await readdir(directory)).sort()) {
    const bytes = await readFile(path.join(directory, file));
    result.push({
      file,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  return result;
}

try {
  const runs = [];
  for (const name of ["first", "second"]) {
    const output = path.join(temporaryRoot, name);
    execFileSync(process.execPath, [path.join(root, "scripts/pack-candidate.mjs")], {
      cwd: root,
      env: { ...process.env, TRACERA_SDK_PACK_OUTPUT: output },
      stdio: "ignore",
    });
    runs.push(await inventory(output));
  }
  if (JSON.stringify(runs[0]) !== JSON.stringify(runs[1])) {
    throw new Error("TRACERA_SDK_CANDIDATE_NOT_DETERMINISTIC");
  }
  process.stdout.write(
    `verified ${runs[0].length} byte-identical candidate files across two builds\n`,
  );
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
