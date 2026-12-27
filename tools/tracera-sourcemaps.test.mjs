import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { build as viteBuild } from "vite";
import {
  DEFAULT_MANIFEST_FILENAME,
  buildDebugIdManifest,
  computeDeterministicDebugId,
  createSourceMapZipArchive,
  extractDebugIdFromCode,
  extractDebugIdFromSourceMap,
  hasEmbeddedSourcesContent,
  injectDebugIdIntoCode,
  injectDebugIdIntoSourceMap,
  injectDirectorySourceMaps,
  parseBooleanFlag,
  traceraEsbuildSourceMapsPlugin,
  traceraRollupSourceMapsPlugin,
  traceraViteSourceMapsPlugin,
  traceraWebpackSourceMapsPlugin,
  uploadSourceMaps,
} from "./tracera-sourcemaps.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOL_CLI_PATH = path.join(__dirname, "tracera-sourcemaps.mjs");

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sha384Sri(content) {
  const digest = createHash("sha384").update(content).digest("base64");
  return `sha384-${digest}`;
}

test("deterministic debugId injection is idempotent and preserves sourceMappingURL", () => {
  const id1 = computeDeterministicDebugId("seed-alpha");
  const id2 = computeDeterministicDebugId("seed-alpha");
  const id3 = computeDeterministicDebugId("seed-beta");

  assert.equal(id1, id2);
  assert.notEqual(id1, id3);
  assert.match(
    id1,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );

  const original =
    "export function run() { return 42; }\n//# sourceMappingURL=app.js.map\n";
  const injected = injectDebugIdIntoCode(original, id1, "assets/app.js");

  assert.equal(extractDebugIdFromCode(injected), id1);
  assert.ok(injected.includes("globalThis"));
  assert.ok(injected.includes("__TRACERA_DEBUG_IDS__"));
  assert.ok(injected.includes("_debugIds"));
  assert.ok(injected.includes('"assets/app.js"'));
  assert.ok(injected.trimEnd().endsWith("//# sourceMappingURL=app.js.map"));
  assert.equal(
    injected.indexOf(`//# debugId=${id1}`) <
      injected.indexOf("//# sourceMappingURL=app.js.map"),
    true,
  );

  // Re-injecting the same debugId is a no-op
  assert.equal(injectDebugIdIntoCode(injected, id1, "assets/app.js"), injected);

  // Map injection
  const mapSource = JSON.stringify({
    version: 3,
    file: "app.js",
    sources: ["src/app.ts"],
    mappings: "AAAA",
  });
  const injectedMap = injectDebugIdIntoSourceMap(mapSource, id1);
  assert.equal(extractDebugIdFromSourceMap(injectedMap), id1);
});

test("Vite plugin injects paired debugId before chunk hashing and SRI calculation", async () => {
  const tmp = makeTempDir("tracera-vite-sri-");
  try {
    fs.writeFileSync(
      path.join(tmp, "index.html"),
      '<!doctype html><html><body><script type="module" src="/main.js"></script></body></html>',
    );
    fs.writeFileSync(
      path.join(tmp, "main.js"),
      'export function explode() { throw new Error("boom"); }\nglobalThis.__explode = explode;\n',
    );

    const sriDuringGenerateBundle = new Map();
    const sriPlugin = {
      name: "downstream-sri",
      generateBundle(_options, bundle) {
        for (const [fileName, asset] of Object.entries(bundle)) {
          if (asset.type === "chunk" && fileName.endsWith(".js")) {
            sriDuringGenerateBundle.set(fileName, {
              sri: sha384Sri(asset.code),
              debugId: extractDebugIdFromCode(asset.code),
            });
          }
        }
      },
    };

    const outDir = path.join(tmp, "dist");
    await viteBuild({
      root: tmp,
      logLevel: "silent",
      build: {
        outDir,
        sourcemap: true,
        minify: "esbuild",
      },
      plugins: [traceraViteSourceMapsPlugin(), sriPlugin],
    });

    assert.equal(sriDuringGenerateBundle.size, 1);
    const [bundlePath, sriRecord] = [...sriDuringGenerateBundle.entries()][0];
    assert.ok(sriRecord.debugId, "SRI plugin should see injected debugId");

    const diskJs = fs.readFileSync(path.join(outDir, bundlePath), "utf8");
    const diskMap = fs.readFileSync(
      path.join(outDir, `${bundlePath}.map`),
      "utf8",
    );
    const manifest = JSON.parse(
      fs.readFileSync(path.join(outDir, DEFAULT_MANIFEST_FILENAME), "utf8"),
    );

    // Crucial SRI invariant: final disk JS hash MUST equal SRI hash computed in generateBundle
    assert.equal(sha384Sri(diskJs), sriRecord.sri);
    assert.equal(extractDebugIdFromCode(diskJs), sriRecord.debugId);
    assert.equal(extractDebugIdFromSourceMap(diskMap), sriRecord.debugId);
    assert.ok(diskJs.includes(JSON.stringify(bundlePath)));
    // Only a single IIFE injection (no duplication after esbuild minification)
    assert.equal(diskJs.split("new Error").length - 1, 2); // 1 in user code + 1 in snippet

    // Manifest maps bundlePath -> { debugId, mapFile } and symbolizer lookups
    assert.deepEqual(manifest.bundles[bundlePath], {
      debugId: sriRecord.debugId,
      mapFile: `${bundlePath}.map`,
    });
    assert.equal(manifest.byDebugId[sriRecord.debugId], `${bundlePath}.map`);
    assert.equal(manifest.byBundlePath[bundlePath], `${bundlePath}.map`);
    assert.deepEqual(manifest.debugIds, [sriRecord.debugId]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Rollup plugin runs generateBundle pre-order before SRI and emits manifest", () => {
  const plugin = traceraRollupSourceMapsPlugin();
  assert.equal(plugin.renderChunk.order, "post");
  assert.equal(plugin.generateBundle.order, "pre");

  const chunkCode = "console.log('hello');\n//# sourceMappingURL=entry.js.map\n";
  const rendered = plugin.renderChunk.handler(chunkCode, {
    fileName: "assets/entry.js",
    name: "entry",
  });
  assert.ok(rendered?.code);
  const debugId = extractDebugIdFromCode(rendered.code);
  assert.ok(debugId);

  const emitted = [];
  const bundle = {
    "assets/entry.js": {
      type: "chunk",
      fileName: "assets/entry.js",
      name: "entry",
      code: rendered.code,
    },
    "assets/entry.js.map": {
      type: "asset",
      fileName: "assets/entry.js.map",
      source: JSON.stringify({
        version: 3,
        file: "entry.js",
        sources: ["src/entry.ts"],
        mappings: "AAAA",
      }),
    },
  };

  plugin.generateBundle.handler.call(
    {
      emitFile(asset) {
        emitted.push(asset);
        bundle[asset.fileName] = asset;
      },
    },
    {},
    bundle,
  );

  // Downstream SRI hash matches post-pre-hook bytes
  const sri = sha384Sri(bundle["assets/entry.js"].code);
  assert.ok(sri.startsWith("sha384-"));
  assert.equal(
    extractDebugIdFromSourceMap(bundle["assets/entry.js.map"].source),
    debugId,
  );
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].fileName, DEFAULT_MANIFEST_FILENAME);
  const manifest = JSON.parse(emitted[0].source);
  assert.deepEqual(manifest.bundles["assets/entry.js"], {
    debugId,
    mapFile: "assets/entry.js.map",
  });
});

test("Webpack plugin hooks processAssets before OPTIMIZE_HASH (SRI) stage", () => {
  const plugin = traceraWebpackSourceMapsPlugin();
  const tappedStages = [];
  const processCallbacks = [];

  const assets = {
    "static/js/app.1234.js": {
      source: () =>
        "window.app=1;\n//# sourceMappingURL=app.1234.js.map\n",
    },
    "static/js/app.1234.js.map": {
      source: () =>
        JSON.stringify({
          version: 3,
          file: "app.1234.js",
          sources: ["src/app.ts"],
          mappings: "AAAA",
        }),
    },
  };

  const compilation = {
    assets,
    hooks: {
      processAssets: {
        tap(opts, cb) {
          tappedStages.push(opts.stage);
          processCallbacks.push({ stage: opts.stage, cb });
        },
      },
    },
    updateAsset(name, source) {
      assets[name] = source;
    },
    emitAsset(name, source) {
      assets[name] = source;
    },
  };

  const compiler = {
    webpack: {
      Compilation: {
        PROCESS_ASSETS_STAGE_DEV_TOOLING: 500,
        PROCESS_ASSETS_STAGE_OPTIMIZE_HASH: 2500,
      },
    },
    hooks: {
      thisCompilation: {
        tap(_name, fn) {
          fn(compilation);
        },
      },
    },
  };

  plugin.apply(compiler);
  assert.equal(tappedStages.length, 1);
  assert.equal(tappedStages[0], 510);
  assert.ok(
    tappedStages[0] < compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_HASH,
    "must run before OPTIMIZE_HASH / SRI stage",
  );

  // Execute tracera plugin stage, then simulate SRI stage at 2500
  processCallbacks[0].cb(assets);

  const finalJs = assets["static/js/app.1234.js"].source();
  const finalMap = assets["static/js/app.1234.js.map"].source();
  const debugId = extractDebugIdFromCode(finalJs);
  assert.ok(debugId);
  assert.equal(extractDebugIdFromSourceMap(finalMap), debugId);

  const manifest = JSON.parse(assets[DEFAULT_MANIFEST_FILENAME].source());
  assert.deepEqual(manifest.bundles["static/js/app.1234.js"], {
    debugId,
    mapFile: "static/js/app.1234.js.map",
  });
});

test("esbuild plugin injects paired debugId in write:false outputFiles and on-disk outdir", async () => {
  const tmp = makeTempDir("tracera-esbuild-");
  try {
    const entry = path.join(tmp, "entry.js");
    fs.writeFileSync(entry, 'export const greet = () => "hi";\n');

    // Mode 1: write: false (in-memory outputFiles before downstream SRI / disk write)
    const memResult = await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      sourcemap: true,
      write: false,
      outdir: path.join(tmp, "mem-dist"),
      plugins: [traceraEsbuildSourceMapsPlugin()],
    });

    const jsOut = memResult.outputFiles.find((f) => f.path.endsWith(".js"));
    const mapOut = memResult.outputFiles.find((f) => f.path.endsWith(".js.map"));
    const manifestOut = memResult.outputFiles.find((f) =>
      f.path.endsWith(DEFAULT_MANIFEST_FILENAME),
    );
    assert.ok(jsOut && mapOut && manifestOut);

    const jsText = Buffer.from(jsOut.contents).toString("utf8");
    const mapText = Buffer.from(mapOut.contents).toString("utf8");
    const debugId = extractDebugIdFromCode(jsText);
    assert.ok(debugId);
    assert.equal(extractDebugIdFromSourceMap(mapText), debugId);

    const manifest = JSON.parse(Buffer.from(manifestOut.contents).toString("utf8"));
    assert.equal(manifest.bundles["entry.js"].debugId, debugId);
    assert.equal(manifest.bundles["entry.js"].mapFile, "entry.js.map");

    // Mode 2: on-disk write: true
    const diskOutDir = path.join(tmp, "disk-dist");
    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      sourcemap: true,
      outdir: diskOutDir,
      plugins: [traceraEsbuildSourceMapsPlugin()],
    });

    const diskJs = fs.readFileSync(path.join(diskOutDir, "entry.js"), "utf8");
    const diskMap = fs.readFileSync(path.join(diskOutDir, "entry.js.map"), "utf8");
    const diskDebugId = extractDebugIdFromCode(diskJs);
    assert.ok(diskDebugId);
    assert.equal(extractDebugIdFromSourceMap(diskMap), diskDebugId);
    assert.ok(fs.existsSync(path.join(diskOutDir, DEFAULT_MANIFEST_FILENAME)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("createSourceMapZipArchive produces a valid PKZIP archive with exact sha256", async () => {
  const tmp = makeTempDir("tracera-zip-");
  try {
    const mapFile = path.join(tmp, "app.js.map");
    fs.writeFileSync(
      mapFile,
      JSON.stringify({
        version: 3,
        file: "app.js",
        debugId: "11111111-1111-4111-8111-111111111111",
        sources: ["src/app.ts"],
        mappings: "AAAA",
      }),
    );
    const manifestJson = JSON.stringify(
      buildDebugIdManifest([
        {
          bundlePath: "assets/app.js",
          mapFile: "assets/app.js.map",
          debugId: "11111111-1111-4111-8111-111111111111",
        },
      ]),
    );
    const zipPath = path.join(tmp, "bundle.zip");

    const result = await createSourceMapZipArchive({
      outputPath: zipPath,
      files: [{ entryName: "assets/app.js.map", fullPath: mapFile }],
      inMemoryEntries: [{ entryName: "manifest.json", content: manifestJson }],
    });

    const rawZip = fs.readFileSync(zipPath);
    assert.equal(result.sizeBytes, rawZip.byteLength);
    assert.equal(
      result.sha256,
      createHash("sha256").update(rawZip).digest("hex"),
    );
    assert.equal(result.entryCount, 2);

    // Verify PKZIP integrity with Python's stdlib zipfile module
    const listing = execFileSync(
      process.platform === "win32" ? "python" : "python3",
      [
        "-c",
        `import zipfile, sys, json; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps(sorted(z.namelist())))`,
        zipPath,
      ],
      { encoding: "utf8" },
    );
    assert.deepEqual(JSON.parse(listing), ["assets/app.js.map", "manifest.json"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function startMockSymbolServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      await handler(req, res, body);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${address.port}/api`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test("uploadSourceMaps executes 3-step upload and strips .map files ONLY after immutable receipt", async () => {
  const tmp = makeTempDir("tracera-upload-ok-");
  const distDir = path.join(tmp, "dist");
  fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(distDir, "assets/app.js"),
    "console.log(1);\n//# sourceMappingURL=app.js.map\n",
  );
  fs.writeFileSync(
    path.join(distDir, "assets/app.js.map"),
    JSON.stringify({
      version: 3,
      file: "app.js",
      sources: ["src/app.ts"],
      mappings: "AAAA",
    }),
  );
  injectDirectorySourceMaps({ dir: distDir });

  const calls = [];
  let uploadedZipBuffer = null;
  const mock = await startMockSymbolServer(async (req, res, body) => {
    calls.push({
      method: req.method,
      url: req.url,
      symbolKey: req.headers["x-tracera-symbol-key"],
      contentType: req.headers["content-type"],
    });

    if (req.method === "POST" && req.url === "/api/symbols/upload-tickets") {
      const json = JSON.parse(body.toString("utf8"));
      assert.equal(json.kind, "sourcemap_bundle");
      assert.equal(json.contentType, "application/zip");
      assert.equal(json.releaseVersion, "1.0.0");
      assert.ok(json.expectedSizeBytes > 0);
      assert.match(json.sha256, /^[0-9a-f]{64}$/u);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          result: { status: "upload_required", ticketId: "tkt_123" },
        }),
      );
      return;
    }

    if (req.method === "PUT" && req.url === "/api/symbols/uploads/tkt_123") {
      uploadedZipBuffer = body;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true, result: { uploaded: true } }));
      return;
    }

    if (
      req.method === "POST" &&
      req.url === "/api/symbols/uploads/tkt_123/complete"
    ) {
      const json = JSON.parse(body.toString("utf8"));
      assert.ok(Array.isArray(json.manifest.debugIds));
      assert.equal(json.manifest.debugIds.length, 1);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          result: { status: "committed", artifactId: "symart_456" },
        }),
      );
      return;
    }

    res.writeHead(404).end();
  });

  try {
    const result = await uploadSourceMaps({
      serverUrl: mock.baseUrl,
      symbolKey: "sym_test_key_001",
      dir: distDir,
      releaseVersion: "1.0.0",
      strip: true,
      stripComment: true,
    });

    assert.equal(result.status, "committed");
    assert.equal(result.artifactId, "symart_456");
    assert.deepEqual(result.strippedMaps, ["assets/app.js.map"]);
    assert.equal(calls.length, 3);
    assert.ok(calls.every((c) => c.symbolKey === "sym_test_key_001"));
    assert.ok(uploadedZipBuffer && uploadedZipBuffer.byteLength === result.sizeBytes);
    assert.equal(
      createHash("sha256").update(uploadedZipBuffer).digest("hex"),
      result.sha256,
    );

    // Public `.map` deleted and sourceMappingURL comment removed after receipt
    assert.equal(fs.existsSync(path.join(distDir, "assets/app.js.map")), false);
    const jsAfter = fs.readFileSync(
      path.join(distDir, "assets/app.js"),
      "utf8",
    );
    assert.equal(jsAfter.includes("sourceMappingURL="), false);
    assert.ok(jsAfter.includes("//# debugId="));
  } finally {
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("uploadSourceMaps rejects 409 SYMBOL_ARTIFACT_IMMUTABLE and server errors without stripping local maps", async () => {
  const tmp1 = makeTempDir("tracera-upload-409-");
  const tmp2 = makeTempDir("tracera-upload-err-");
  for (const dir of [tmp1, tmp2]) {
    fs.writeFileSync(path.join(dir, "bundle.js"), "console.log('x');\n");
    fs.writeFileSync(
      path.join(dir, "bundle.js.map"),
      JSON.stringify({
        version: 3,
        file: "bundle.js",
        sources: ["src/bundle.ts"],
        mappings: "AAAA",
      }),
    );
    injectDirectorySourceMaps({ dir });
  }

  let mode = "immutable";
  const mock = await startMockSymbolServer(async (_req, res) => {
    if (mode === "immutable") {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          success: false,
          code: "SYMBOL_ARTIFACT_IMMUTABLE",
          message: "Already committed",
        }),
      );
      return;
    }
    res.writeHead(500, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        success: false,
        code: "INTERNAL_ERROR",
        message: "Storage unavailable",
      }),
    );
  });

  try {
    // 409 SYMBOL_ARTIFACT_IMMUTABLE (different digest conflict) -> MUST throw and preserve `.map`
    await assert.rejects(
      () =>
        uploadSourceMaps({
          serverUrl: mock.baseUrl,
          symbolKey: "sym_immutable_test",
          dir: tmp1,
          strip: true,
        }),
      /Symbol upload ticket rejected \(409\): SYMBOL_ARTIFACT_IMMUTABLE/u,
    );
    assert.equal(fs.existsSync(path.join(tmp1, "bundle.js.map")), true);

    // 500 error -> throws and MUST NOT strip `.map`
    mode = "error";
    await assert.rejects(
      () =>
        uploadSourceMaps({
          serverUrl: mock.baseUrl,
          symbolKey: "sym_error_test",
          dir: tmp2,
          strip: true,
        }),
      /Symbol upload ticket rejected \(500\)/u,
    );
    assert.equal(fs.existsSync(path.join(tmp2, "bundle.js.map")), true);

    // Invalid symbol key rejected before network call
    await assert.rejects(
      () =>
        uploadSourceMaps({
          serverUrl: mock.baseUrl,
          symbolKey: "pk_not_a_symbol_key",
          dir: tmp2,
          strip: true,
        }),
      /TRACERA_SYMBOL_KEY/u,
    );

    // CLI smoke check for `inject`
    const cliOut = execFileSync(
      process.execPath,
      [TOOL_CLI_PATH, "inject", "--dir", tmp2],
      { encoding: "utf8" },
    );
    const parsedCli = JSON.parse(cliOut);
    assert.equal(parsedCli.entries.length, 1);
  } finally {
    await mock.close();
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test("F16: warns when source maps lack embedded sourcesContent during upload", async () => {
  assert.equal(
    hasEmbeddedSourcesContent(
      JSON.stringify({ version: 3, sources: ["a.ts"], sourcesContent: ["const a = 1;"], mappings: "" }),
    ),
    true,
  );
  assert.equal(
    hasEmbeddedSourcesContent(
      JSON.stringify({ version: 3, sources: ["a.ts"], mappings: "" }),
    ),
    false,
  );

  const tmp = makeTempDir("tracera-missing-sc-");
  try {
    fs.writeFileSync(path.join(tmp, "app.js"), "console.log(1);\n//# sourceMappingURL=app.js.map\n");
    fs.writeFileSync(
      path.join(tmp, "app.js.map"),
      JSON.stringify({ version: 3, file: "app.js", sources: ["src/app.ts"], mappings: "AAAA" }),
    );
    const warnings = [];
    const result = await uploadSourceMaps({
      serverUrl: "http://127.0.0.1:7100/api",
      symbolKey: "sym_warn_test",
      dir: tmp,
      onWarn: (msg) => warnings.push(msg),
      fetch: async () =>
        new Response(
          JSON.stringify({
            success: true,
            result: { status: "committed", artifactId: "sym_warn_1" },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /lack embedded sourcesContent/i);
    assert.deepEqual(result.warnings.missingSourcesContent, ["app.js.map"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function buildWithVite(root, outDir, extra = {}) {
  await viteBuild({
    root,
    logLevel: "silent",
    build: {
      outDir,
      emptyOutDir: false,
      sourcemap: true,
      minify: "esbuild",
      lib: { entry: path.join(root, "main.js"), formats: ["es"], fileName: "main" },
      ...extra,
    },
    plugins: [traceraViteSourceMapsPlugin()],
  });
  return JSON.parse(fs.readFileSync(path.join(outDir, DEFAULT_MANIFEST_FILENAME), "utf8"));
}

test("debugId follows the original sources embedded in the map and stays reproducible", async () => {
  const tmp = makeTempDir("tracera-debugid-source-");
  try {
    const source = path.join(tmp, "main.js");
    fs.writeFileSync(source, "export const answer = () => 42;\n");
    const first = await buildWithVite(tmp, path.join(tmp, "a"));
    const again = await buildWithVite(tmp, path.join(tmp, "b"));
    fs.writeFileSync(source, "// moved down\n\nexport const answer = () => 42;\n");
    const commented = await buildWithVite(tmp, path.join(tmp, "c"));
    assert.deepEqual(again.debugIds, first.debugIds);
    assert.notDeepEqual(commented.debugIds, first.debugIds);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("several builds into one directory share a complete manifest", async () => {
  const tmp = makeTempDir("tracera-shared-out-");
  try {
    fs.writeFileSync(path.join(tmp, "main.js"), "export const answer = () => 42;\n");
    fs.writeFileSync(path.join(tmp, "other.js"), "export const other = () => 7;\n");
    const outDir = path.join(tmp, "dist");
    const dual = await buildWithVite(tmp, outDir, {
      lib: { entry: path.join(tmp, "main.js"), formats: ["es", "cjs"], fileName: "main" },
    });
    assert.equal(dual.entries.length, 2);
    const added = await buildWithVite(tmp, outDir, {
      lib: { entry: path.join(tmp, "other.js"), formats: ["es"], fileName: "other" },
    });
    assert.equal(added.entries.length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("esbuild plugin only touches files of its own build", async () => {
  const tmp = makeTempDir("tracera-esbuild-scope-");
  try {
    fs.writeFileSync(path.join(tmp, "entry.js"), "console.log(1);\n");
    const foreignMap = JSON.stringify({ version: 3, sources: ["x.ts"], mappings: "AAAA" });
    const foreign = [path.join(tmp, "vendor"), path.join(tmp, "node_modules", "dep")];
    for (const dir of foreign) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "index.js"), "module.exports = 1;\n");
      fs.writeFileSync(path.join(dir, "index.js.map"), foreignMap);
    }
    // `outfile` in the project root makes the root the output directory.
    await esbuild.build({
      absWorkingDir: tmp,
      entryPoints: ["entry.js"],
      sourcemap: true,
      outfile: "bundle.js",
      plugins: [traceraEsbuildSourceMapsPlugin()],
    });
    for (const dir of foreign) {
      assert.equal(fs.readFileSync(path.join(dir, "index.js"), "utf8"), "module.exports = 1;\n");
      assert.equal(fs.readFileSync(path.join(dir, "index.js.map"), "utf8"), foreignMap);
    }
    const manifest = JSON.parse(
      fs.readFileSync(path.join(tmp, DEFAULT_MANIFEST_FILENAME), "utf8"),
    );
    assert.deepEqual(manifest.entries.map((entry) => entry.bundlePath), ["bundle.js"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function writeBundle(dir, name) {
  fs.writeFileSync(path.join(dir, name), `console.log("${name}");\n`);
  fs.writeFileSync(
    path.join(dir, `${name}.map`),
    JSON.stringify({ version: 3, sources: [`${name}.ts`], sourcesContent: ["x"], mappings: "AAAA" }),
  );
}

test("directory injection skips dependencies and writes nothing when one map is broken", () => {
  const tmp = makeTempDir("tracera-inject-atomic-");
  try {
    writeBundle(tmp, "a.js");
    fs.mkdirSync(path.join(tmp, "node_modules"));
    writeBundle(path.join(tmp, "node_modules"), "dep.js");
    const before = fs.readFileSync(path.join(tmp, "a.js"), "utf8");
    fs.writeFileSync(path.join(tmp, "z.js"), "console.log('z');\n");
    fs.writeFileSync(path.join(tmp, "z.js.map"), "{ truncated");
    assert.throws(() => injectDirectorySourceMaps({ dir: tmp }), /z\.js\.map/u);
    assert.equal(fs.readFileSync(path.join(tmp, "a.js"), "utf8"), before);
    assert.equal(fs.existsSync(path.join(tmp, DEFAULT_MANIFEST_FILENAME)), false);

    fs.rmSync(path.join(tmp, "z.js.map"));
    const manifest = injectDirectorySourceMaps({ dir: tmp });
    assert.deepEqual(manifest.entries.map((entry) => entry.bundlePath), ["a.js"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("upload refuses maps the manifest does not cover and never follows redirects", async () => {
  const tmp = makeTempDir("tracera-upload-guard-");
  try {
    writeBundle(tmp, "a.js");
    injectDirectorySourceMaps({ dir: tmp });
    writeBundle(tmp, "stale.js");
    const requests = [];
    const upload = () =>
      uploadSourceMaps({
        serverUrl: "https://tracera.example.com/api",
        symbolKey: "sym_guard_test",
        dir: tmp,
        strip: true,
        fetch: async (url, init) => {
          requests.push({ url: String(url), redirect: init.redirect });
          return new Response(null, {
            status: 307,
            headers: { location: "https://elsewhere.example/" },
          });
        },
      });
    await assert.rejects(upload, /stale\.js\.map/u);
    assert.equal(requests.length, 0);

    injectDirectorySourceMaps({ dir: tmp });
    await assert.rejects(upload, /307/u);
    assert.deepEqual(requests.map((request) => request.redirect), ["manual"]);
    assert.ok(fs.existsSync(path.join(tmp, "a.js.map")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("boolean flags accept only a bare flag, true or false", () => {
  assert.equal(parseBooleanFlag("strip", undefined), false);
  assert.equal(parseBooleanFlag("strip", true), true);
  assert.equal(parseBooleanFlag("strip", "false"), false);
  for (const value of ["no", "0", "", "dist"]) {
    assert.throws(() => parseBooleanFlag("strip", value), /--strip/u);
  }
});

test("Vite loads vite.config.mjs importing traceraViteSourceMapsPlugin without hashbang errors", async () => {
  const tmp = makeTempDir("tracera-vite-config-load-");
  try {
    fs.writeFileSync(
      path.join(tmp, "index.html"),
      '<!doctype html><html><body><script type="module" src="/main.js"></script></body></html>',
    );
    fs.writeFileSync(
      path.join(tmp, "main.js"),
      'export function run() { return "ok"; }\nconsole.log(run());\n',
    );
    fs.writeFileSync(
      path.join(tmp, "vite.config.mjs"),
      `import { traceraViteSourceMapsPlugin } from ${JSON.stringify(TOOL_CLI_PATH)};\n` +
        `export default {\n` +
        `  logLevel: "silent",\n` +
        `  build: { outDir: "dist", sourcemap: true },\n` +
        `  plugins: [traceraViteSourceMapsPlugin()],\n` +
        `};\n`,
    );
    await viteBuild({
      root: tmp,
      configFile: path.join(tmp, "vite.config.mjs"),
    });
    const manifestPath = path.join(tmp, "dist", DEFAULT_MANIFEST_FILENAME);
    assert.equal(fs.existsSync(manifestPath), true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.ok(manifest.entries.length >= 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
