import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import process from "node:process";
import { pnpm } from "./pnpm.mjs";

const platform = process.argv[2];
const definitions = {
  wechat: {
    directory: "wechat-miniapp",
    pageAssets: ["index.json", "index.wxml", "index.wxss"],
  },
};
const definition = definitions[platform];
if (!definition) {
  throw new Error("Usage: node scripts/build-miniapp-example.mjs <wechat>");
}

const workspace = resolve(import.meta.dirname, "..");
const source = resolve(workspace, "examples", definition.directory);
const output = resolve(source, "dist");
const pages = ["index", "detail"];
rmSync(output, { recursive: true, force: true });
for (const page of pages) {
  mkdirSync(resolve(output, "pages", page), { recursive: true });
}

const esbuild = (...arguments_) =>
  execFileSync(...pnpm("exec", "esbuild", ...arguments_), {
    cwd: workspace,
    env: process.env,
    stdio: "inherit",
  });

esbuild(
  resolve(source, "app.ts"),
  "--bundle",
  "--platform=browser",
  "--format=cjs",
  "--target=es2018",
  "--sourcemap",
  `--outfile=${resolve(output, "app.js")}`,
);
for (const page of pages) {
  esbuild(
    resolve(source, "pages", page, "index.ts"),
    "--bundle",
    "--external:../../app",
    "--platform=browser",
    "--format=cjs",
    "--target=es2018",
    "--sourcemap",
    `--outfile=${resolve(output, "pages", page, "index.js")}`,
  );
}

copyFileSync(resolve(source, "app.json"), resolve(output, "app.json"));
for (const page of pages) {
  for (const asset of definition.pageAssets) {
    copyFileSync(
      resolve(source, "pages", page, asset),
      resolve(output, "pages", page, asset),
    );
  }
}
