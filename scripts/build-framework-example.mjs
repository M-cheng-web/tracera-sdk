import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pnpm } from "./pnpm.mjs";

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runtime = process.argv[2];

const definitions = {
  next: {
    cwd: resolve(workspaceRoot, "examples/next"),
    command: "next",
    cleanup: ["examples/next/.next-example-build"],
    env: {
      NEXT_TELEMETRY_DISABLED: "1",
      TRACERA_NEXT_DIST_DIR: ".next-example-build",
    },
  },
  nuxt: {
    cwd: resolve(workspaceRoot, "examples/nuxt"),
    command: "nuxt",
    cleanup: [
      "examples/nuxt/.nuxt-example-build",
      "examples/nuxt/.output-example-build",
    ],
    env: {
      TRACERA_NUXT_BUILD_DIR: ".nuxt-example-build",
      TRACERA_NUXT_OUTPUT_DIR: ".output-example-build",
    },
  },
};

const definition = definitions[runtime];
if (!definition) throw new Error(`UNKNOWN_FRAMEWORK_EXAMPLE:${runtime}`);

async function cleanup() {
  await Promise.all(
    definition.cleanup.map((path) =>
      rm(resolve(workspaceRoot, path), { recursive: true, force: true }),
    ),
  );
}

await cleanup();
let exitCode = 1;
try {
  exitCode = await new Promise((resolveExit, reject) => {
    const child = spawn(...pnpm("exec", definition.command, "build"), {
      cwd: definition.cwd,
      stdio: "inherit",
      env: { ...process.env, ...definition.env },
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) reject(new Error(`${runtime.toUpperCase()}_BUILD_SIGNAL:${signal}`));
      else resolveExit(code ?? 1);
    });
  });
} finally {
  await cleanup();
}

if (exitCode !== 0) process.exitCode = exitCode;
