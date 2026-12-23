import { basename, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

const exampleId = basename(process.cwd());
const examplePorts: Readonly<Record<string, number>> = Object.freeze({
  vanilla: 7300,
  next: 7305,
  angular: 7306,
  svelte: 7307,
  "electron-renderer": 7308,
  uniapp: 7309,
  "custom-plugin": 7310,
  "custom-server": 7311,
});

const port = examplePorts[exampleId];
if (!port) throw new Error(`UNKNOWN_EXAMPLE_PROJECT:${exampleId}`);

const workspaceFile = (path: string) =>
  fileURLToPath(new URL(`../${path}`, import.meta.url));

export default defineConfig({
  root: process.cwd(),
  resolve: {
    alias: [
      { find: "@tracera/browser/plugin", replacement: workspaceFile("packages/browser/src/plugin.ts") },
      { find: "@tracera/browser", replacement: workspaceFile("packages/browser/src/index.ts") },
      { find: "@tracera/internal-core", replacement: workspaceFile("packages/internal-core/src/index.ts") },
      { find: "@tracera/protocol", replacement: workspaceFile("packages/protocol/src/index.ts") },
      { find: "@tracera/uniapp", replacement: workspaceFile("packages/uniapp/src/index.ts") },
      { find: "@tracera/plugin-page-spy", replacement: workspaceFile("packages/plugin-page-spy/src/index.ts") },
      { find: "@tracera/plugin-record-screen", replacement: workspaceFile("packages/plugin-record-screen/src/index.ts") },
    ],
  },
  server: {
    host: "127.0.0.1",
    port,
    strictPort: true,
  },
  plugins: [
    ...(exampleId === "svelte" ? [svelte()] : []),
    {
      name: "tracera-sdk-example-http-fixtures",
      configureServer(server) {
        server.middlewares.use("/tracera-example-fixtures/ok", (_request, response) => {
          response.statusCode = 200;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ ok: true, source: "sdk-example" }));
        });
        server.middlewares.use("/tracera-example-fixtures/slow", (_request, response) => {
          setTimeout(() => {
            if (response.writableEnded) return;
            response.statusCode = 200;
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify({ ok: true, slow: true, source: "sdk-example" }));
          }, 3_200);
        });
        server.middlewares.use("/tracera-example-fixtures/failure", (_request, response) => {
          response.statusCode = 503;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ ok: false, code: "EXAMPLE_FAILURE" }));
        });
        server.middlewares.use("/tracera-example-fixtures/business-failure", (_request, response) => {
          response.statusCode = 200;
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ ok: false, code: "BUSINESS_REJECTED" }));
        });
        server.middlewares.use("/tracera-example-fixtures/asset-script", (_request, response) => {
          response.statusCode = 200;
          response.setHeader("content-type", "text/javascript; charset=utf-8");
          response.end("globalThis.__TRACERA_EXAMPLE_ASSET__ = 'loaded';");
        });
        server.middlewares.use("/tracera-example-fixtures/asset-style", (_request, response) => {
          response.statusCode = 200;
          response.setHeader("content-type", "text/css; charset=utf-8");
          response.end(".tracera-local-fixture{--tracera-example-loaded:1}");
        });
        server.middlewares.use("/tracera-example-fixtures/asset-image", (_request, response) => {
          response.statusCode = 200;
          response.setHeader("content-type", "image/svg+xml; charset=utf-8");
          response.end("<svg xmlns='http://www.w3.org/2000/svg' width='150' height='84'><rect width='150' height='84' fill='#175cd3'/><text x='18' y='48' fill='white'>Local asset</text></svg>");
        });
        server.middlewares.use("/tracera-example-fixtures/asset-failure", (_request, response) => {
          response.statusCode = 404;
          response.setHeader("content-type", "text/plain; charset=utf-8");
          response.end("missing example resource");
        });
      },
    },
  ],
  build: {
    outDir: resolve(workspaceFile(".artifacts/examples-dist"), exampleId),
    emptyOutDir: true,
    sourcemap: true,
  },
});
