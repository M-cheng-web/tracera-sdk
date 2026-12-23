import { spawn, spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pnpm } from "./pnpm.mjs";

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const examples = [
  ["vanilla", "vite"],
  ["next", "next"],
  ["angular", "vite"],
  ["svelte", "vite"],
  ["electron-renderer", "vite"],
  ["uniapp", "vite"],
  ["custom-plugin", "vite"],
  ["custom-server", "vite"],
];

const children = new Set();
let stopping = false;

await Promise.all([
  rm(resolve(workspaceRoot, "examples/next/.next-runtime-smoke"), {
    recursive: true,
    force: true,
  }),
  rm(resolve(workspaceRoot, "examples/nuxt/.nuxt-runtime-smoke"), {
    recursive: true,
    force: true,
  }),
]);

function stop(signal = "SIGTERM") {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    // Killing the cmd.exe that hosts pnpm would leave the dev server running.
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
    } else child.kill(signal);
  }
}

for (const [id, runtime] of examples) {
  const port = 7400 + examples.findIndex(([candidate]) => candidate === id);
  const packageName = `@tracera/example-${id}`;
  const runtimeArgs =
    runtime === "next"
      ? ["next", "dev", "--hostname", "127.0.0.1", "--port", String(port)]
      : runtime === "nuxt"
        ? ["nuxt", "dev", "--host", "127.0.0.1", "--port", String(port)]
        : [
            "vite",
            "--config",
            "../vite.config.ts",
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--strictPort",
          ];
  const child = spawn(
    ...pnpm("--filter", packageName, "exec", ...runtimeArgs),
    {
      stdio: "inherit",
      env: {
        ...process.env,
        TRACERA_NEXT_DIST_DIR: ".next-runtime-smoke",
        TRACERA_NUXT_BUILD_DIR: ".nuxt-runtime-smoke",
      },
    },
  );
  children.add(child);
  child.once("exit", (code, signal) => {
    children.delete(child);
    if (stopping) return;
    console.error(
      `[examples-runtime] ${id} exited before shutdown (${signal ?? code ?? "unknown"})`,
    );
    process.exitCode = typeof code === "number" && code !== 0 ? code : 1;
    stop();
  });
}

process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));
process.once("SIGHUP", () => stop("SIGHUP"));

await new Promise((resolve) => {
  const timer = setInterval(() => {
    if (children.size === 0) {
      clearInterval(timer);
      resolve();
    }
  }, 100);
});

await Promise.all([
  rm(resolve(workspaceRoot, "examples/next/.next-runtime-smoke"), {
    recursive: true,
    force: true,
  }),
  rm(resolve(workspaceRoot, "examples/nuxt/.nuxt-runtime-smoke"), {
    recursive: true,
    force: true,
  }),
]);
