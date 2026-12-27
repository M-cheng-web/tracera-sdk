/**
 * Tracera 1.0 Zero-Dependency Source Map Debug ID Plugins & Symbol Uploader
 *
 * Exports:
 * - traceraViteSourceMapsPlugin(options)
 * - traceraRollupSourceMapsPlugin(options)
 * - traceraWebpackSourceMapsPlugin(options)
 * - traceraEsbuildSourceMapsPlugin(options)
 * - computeDeterministicDebugId(seed)
 * - injectDebugIdIntoCode(code, debugId, bundlePath)
 * - injectDebugIdIntoSourceMap(mapSource, debugId)
 * - buildDebugIdManifest(records)
 * - injectDirectorySourceMaps(options)
 * - createSourceMapZipArchive(options)
 * - uploadSourceMaps(options)
 *
 * CLI usage:
 *   TRACERA_SYMBOL_KEY=sym_... node tools/tracera-sourcemaps.mjs upload \
 *     --server-url https://tracera.example.com/api \
 *     --dir dist \
 *     [--release 1.0.0] \
 *     [--strip] \
 *     [--strip-comment]
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as zlib from "node:zlib";

export const DEFAULT_MANIFEST_FILENAME = "tracera-debug-id-manifest.json";
const JS_FILE_PATTERN = /\.(?:[cm]?js)$/iu;
const DEBUG_ID_COMMENT_PATTERN = /\/\/#\s*debugId=([0-9a-fA-F-]{32,64})\b/u;
const SOURCE_MAPPING_URL_PATTERN =
  /(\r?\n?\/\/[#@]\s*sourceMappingURL=[^\r\n]*\s*)$/u;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function toPosixPath(input) {
  return String(input || "")
    .replace(/\\/gu, "/")
    .replace(/^(?:\.\/|\/)+/u, "");
}

/** A flag is on when bare or `true`, off when absent or `false`; anything else is a mistake. */
export function parseBooleanFlag(name, value) {
  if (value === undefined || value === false || value === "false") return false;
  if (value === true || value === "true") return true;
  throw new Error(`--${name} takes no value, true or false (received "${value}")`);
}

function isJsAssetPath(fileName) {
  return JS_FILE_PATTERN.test(fileName) && !fileName.endsWith(".map");
}

function formatUuidFromBytes(bytes) {
  const copy = Uint8Array.from(bytes.subarray(0, 16));
  // RFC 4122 version 4 & variant 10xx
  copy[6] = (copy[6] & 0x0f) | 0x40;
  copy[8] = (copy[8] & 0x3f) | 0x80;
  const hex = Buffer.from(copy).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Generates a deterministic RFC 4122 v4-formatted UUID from seed content so
 * reproducible builds produce identical debugIds, chunk hashes, and SRI digests.
 */
export function computeDeterministicDebugId(seed) {
  const hash = createHash("sha256");
  if (typeof seed === "string" || Buffer.isBuffer(seed) || seed instanceof Uint8Array) {
    hash.update(seed);
  } else {
    hash.update(JSON.stringify(seed));
  }
  return formatUuidFromBytes(hash.digest());
}

export function extractDebugIdFromCode(code) {
  if (typeof code !== "string") return null;
  const match = DEBUG_ID_COMMENT_PATTERN.exec(code);
  return match?.[1]?.toLowerCase() ?? null;
}

export function extractDebugIdFromSourceMap(mapSource) {
  try {
    const parsed =
      typeof mapSource === "string"
        ? JSON.parse(mapSource)
        : Buffer.isBuffer(mapSource) || mapSource instanceof Uint8Array
          ? JSON.parse(Buffer.from(mapSource).toString("utf8"))
          : mapSource;
    if (!parsed || typeof parsed !== "object") return null;
    const raw = parsed.debugId ?? parsed.debug_id;
    if (typeof raw === "string" && raw.trim().length > 0) {
      return raw.trim().toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Appends the Tracera debugId registration snippet and `//# debugId=<uuid>`
 * comment at the end of a JS bundle (before any trailing `//# sourceMappingURL`),
 * preserving lines 1..N and exact column mappings for source maps.
 */
export function injectDebugIdIntoCode(code, debugId, bundlePath) {
  if (typeof code !== "string") {
    throw new TypeError("code must be a string");
  }
  const normalizedId = String(debugId || "").trim().toLowerCase();
  if (!normalizedId || normalizedId.length > 120) {
    throw new TypeError("debugId is invalid");
  }
  if (extractDebugIdFromCode(code) === normalizedId) {
    return code;
  }
  const normalizedBundle = toPosixPath(bundlePath || "");
  const mappingMatch = SOURCE_MAPPING_URL_PATTERN.exec(code);
  const trailingComment = mappingMatch ? mappingMatch[1] : "";
  const body = trailingComment
    ? code.slice(0, code.length - trailingComment.length)
    : code;
  const keyLiteral = JSON.stringify(normalizedBundle);
  const idLiteral = JSON.stringify(normalizedId);
  const separator = body.length > 0 && !body.endsWith("\n") ? "\n" : "";
  const snippetLine = `${body}${separator}`.split("\n").length;
  const snippet =
    `;(function(){try{` +
    `var g=typeof globalThis!=="undefined"?globalThis:typeof window!=="undefined"?window:typeof self!=="undefined"?self:{};` +
    `var s=(new Error()).stack;` +
    `var d=${idLiteral};` +
    `var k=${keyLiteral};` +
    `var m=g.__TRACERA_DEBUG_IDS__||(g.__TRACERA_DEBUG_IDS__={});` +
    `if(k)m[k]=d;if(s)m[s]=d;` +
    `var r=g._debugIds||(g._debugIds={});` +
    `if(k)r[k]=d;if(s)r[s]=d;` +
    `var q=g.__TRACERA_DEBUG_ID_RANGES__||(g.__TRACERA_DEBUG_ID_RANGES__=[]);` +
    `if(s)q.push([s,d,${snippetLine}]);` +
    `}catch(_){}})();`;
  const cleanedTrailing = trailingComment
    ? `\n${trailingComment.replace(/^\r?\n/u, "")}`
    : "\n";
  const alreadyInjectedSnippet =
    body.includes("__TRACERA_DEBUG_IDS__") && body.includes(normalizedId);
  if (alreadyInjectedSnippet) {
    return `${body}${separator}//# debugId=${normalizedId}${cleanedTrailing}`;
  }
  return `${body}${separator}${snippet}\n//# debugId=${normalizedId}${cleanedTrailing}`;
}

export function hasEmbeddedSourcesContent(mapSource) {
  try {
    const parsed =
      typeof mapSource === "string"
        ? JSON.parse(mapSource)
        : Buffer.isBuffer(mapSource) || mapSource instanceof Uint8Array
          ? JSON.parse(Buffer.from(mapSource).toString("utf8"))
          : mapSource;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    if (!Array.isArray(parsed.sourcesContent) || parsed.sourcesContent.length === 0) {
      return false;
    }
    return parsed.sourcesContent.some(
      (entry) => typeof entry === "string" && entry.trim().length > 0,
    );
  } catch {
    return false;
  }
}

export function injectDebugIdIntoSourceMap(mapSource, debugId) {
  const normalizedId = String(debugId || "").trim().toLowerCase();
  if (!normalizedId || normalizedId.length > 120) {
    throw new TypeError("debugId is invalid");
  }
  const raw =
    typeof mapSource === "string"
      ? mapSource
      : Buffer.from(mapSource).toString("utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("Source map must be a JSON object");
  }
  parsed.debugId = normalizedId;
  return JSON.stringify(parsed);
}

/**
 * Builds the canonical per-chunk manifest compatible with both customer lookup
 * (`bundles[bundlePath] = { debugId, mapFile }`) and Tracera's server-side
 * `tracera-symbolizer` (`entries`, `debugIds`, `byDebugId`, `byBundlePath`).
 */
export function buildDebugIdManifest(records) {
  const sorted = [...records]
    .map((entry) => ({
      bundlePath: toPosixPath(entry.bundlePath),
      mapFile: toPosixPath(entry.mapFile),
      debugId: String(entry.debugId).trim().toLowerCase(),
    }))
    .filter((entry) => entry.bundlePath && entry.mapFile && entry.debugId)
    .sort((left, right) => left.bundlePath.localeCompare(right.bundlePath));

  const bundles = {};
  const byDebugId = {};
  const byBundlePath = {};
  const debugIdSet = new Set();
  const entries = [];

  for (const item of sorted) {
    bundles[item.bundlePath] = {
      debugId: item.debugId,
      mapFile: item.mapFile,
    };
    byDebugId[item.debugId] = item.mapFile;
    byBundlePath[item.bundlePath] = item.mapFile;
    debugIdSet.add(item.debugId);
    entries.push({
      bundlePath: item.bundlePath,
      mapPath: item.mapFile,
      debugId: item.debugId,
    });
  }

  return {
    schemaVersion: 1,
    bundles,
    entries,
    debugIds: [...debugIdSet].sort(),
    byDebugId,
    byBundlePath,
  };
}

function readManifestRecords(dir, manifestFileName) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, manifestFileName), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`Cannot read ${path.join(dir, manifestFileName)}: ${error.message}`);
  }
  const listed =
    raw?.bundles && typeof raw.bundles === "object"
      ? Object.entries(raw.bundles).map(([bundlePath, info]) => ({ ...info, bundlePath }))
      : Array.isArray(raw?.entries)
        ? raw.entries.map((entry) => ({ ...entry, mapFile: entry?.mapPath || entry?.mapFile }))
        : [];
  return listed
    .filter((entry) => entry.bundlePath && entry.mapFile && entry.debugId)
    .map(({ bundlePath, mapFile, debugId }) => ({ bundlePath, mapFile, debugId }));
}

function isOnDisk(dir, record) {
  try {
    const map = fs.readFileSync(path.join(dir, record.mapFile), "utf8");
    return extractDebugIdFromSourceMap(map) === String(record.debugId).toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Records of every build that wrote into a directory. Several entries, formats or
 * compilers may share one output directory and would otherwise overwrite each other's manifest.
 */
const recordsByManifest = new Map();

function mergeManifest(dir, manifestFileName, records) {
  if (!dir) return buildDebugIdManifest(records);
  const key = path.resolve(dir, manifestFileName);
  const known = recordsByManifest.get(key) ?? new Map();
  recordsByManifest.set(key, known);
  let onDisk = null;
  try {
    onDisk = readManifestRecords(dir, manifestFileName);
  } catch {
    // Being replaced anyway.
  }
  for (const record of onDisk ?? []) {
    if (!known.has(record.bundlePath)) known.set(record.bundlePath, record);
  }
  for (const record of records) known.set(record.bundlePath, record);
  const own = new Set(records.map((record) => record.bundlePath));
  return buildDebugIdManifest(
    [...known.values()].filter((record) => own.has(record.bundlePath) || isOnDisk(dir, record)),
  );
}

/** Parallel outputs may finish in any order, so the merged manifest is written once more after each. */
function settleManifest(dir, manifestFileName) {
  if (!dir) return;
  const written = readManifestRecords(dir, manifestFileName);
  if (!written) return;
  const manifest = mergeManifest(dir, manifestFileName, written);
  if (manifest.entries.length > written.length) {
    fs.writeFileSync(
      path.join(dir, manifestFileName),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
  }
}

function makeRawAssetSource(content) {
  const buffer = Buffer.isBuffer(content)
    ? content
    : Buffer.from(String(content), "utf8");
  const text = buffer.toString("utf8");
  return {
    source() {
      return text;
    },
    buffer() {
      return buffer;
    },
    size() {
      return buffer.byteLength;
    },
    map() {
      return null;
    },
    sourceAndMap() {
      return { source: text, map: null };
    },
    updateHash(hash) {
      hash.update(buffer);
    },
  };
}

function createRollupCoreHooks(options = {}) {
  const manifestFileName = options.manifestFileName || DEFAULT_MANIFEST_FILENAME;
  const renderedDebugIds = new Map();
  const sourceDigests = new Map();
  const outputDir = (outputOptions) =>
    outputOptions?.dir ?? (outputOptions?.file ? path.dirname(outputOptions.file) : null);
  // The map embeds original sources that may differ while the rendered code does not
  // (comments, types), and the map itself does not exist yet when the chunk is rendered.
  const sourceSeed = (chunk) => {
    const root = toPosixPath(process.cwd());
    return (chunk?.moduleIds ?? Object.keys(chunk?.modules ?? {}))
      .map((id) => `${toPosixPath(id).split(root).join("")}\0${sourceDigests.get(id) ?? ""}`)
      .join("\0");
  };

  return {
    transform: {
      order: "pre",
      handler(code, id) {
        sourceDigests.set(id, createHash("sha256").update(String(code)).digest("hex"));
        return null;
      },
    },
    renderChunk: {
      order: "post",
      handler(code, chunk) {
        const fileName = toPosixPath(chunk?.fileName || chunk?.name || "");
        if (fileName && !isJsAssetPath(fileName)) return null;
        const existing = extractDebugIdFromCode(code);
        const debugId =
          existing ??
          computeDeterministicDebugId(
            `rollup\0${chunk?.name || fileName}\0${code}\0${sourceSeed(chunk)}`,
          );
        if (chunk?.fileName) renderedDebugIds.set(toPosixPath(chunk.fileName), debugId);
        if (chunk?.name) renderedDebugIds.set(`name:${chunk.name}`, debugId);
        const injected = injectDebugIdIntoCode(code, debugId, fileName);
        return { code: injected, map: null };
      },
    },
    generateBundle: {
      order: "pre",
      handler(outputOptions, bundle) {
        if (!bundle || typeof bundle !== "object") return;
        const records = [];
        for (const [assetName, output] of Object.entries(bundle)) {
          if (!output || output.type !== "chunk") continue;
          const bundlePath = toPosixPath(output.fileName || assetName);
          if (!isJsAssetPath(bundlePath)) continue;

          const mapKey = Object.prototype.hasOwnProperty.call(
            bundle,
            `${assetName}.map`,
          )
            ? `${assetName}.map`
            : Object.prototype.hasOwnProperty.call(bundle, `${bundlePath}.map`)
              ? `${bundlePath}.map`
              : null;
          const mapAsset = mapKey ? bundle[mapKey] : null;
          const mapSourceRaw =
            mapAsset && mapAsset.type === "asset"
              ? typeof mapAsset.source === "string"
                ? mapAsset.source
                : Buffer.from(mapAsset.source).toString("utf8")
              : output.map
                ? typeof output.map === "string"
                  ? output.map
                  : JSON.stringify(output.map)
                : null;

          const existingCodeId = extractDebugIdFromCode(output.code);
          const existingMapId = mapSourceRaw
            ? extractDebugIdFromSourceMap(mapSourceRaw)
            : null;
          const debugId =
            existingCodeId ??
            renderedDebugIds.get(bundlePath) ??
            (output.name ? renderedDebugIds.get(`name:${output.name}`) : null) ??
            existingMapId ??
            computeDeterministicDebugId(
              `bundle\0${bundlePath}\0${output.code}\0${mapSourceRaw ?? ""}`,
            );

          // If renderChunk did not run (e.g. direct generateBundle invocation),
          // inject into chunk.code now BEFORE downstream SRI plugins hash it.
          if (!existingCodeId) {
            output.code = injectDebugIdIntoCode(output.code, debugId, bundlePath);
          }

          if (mapAsset && mapAsset.type === "asset" && mapSourceRaw) {
            mapAsset.source = injectDebugIdIntoSourceMap(mapSourceRaw, debugId);
          }
          if (output.map && typeof output.map === "object") {
            output.map.debugId = debugId;
          }

          if (mapKey || output.map) {
            records.push({
              bundlePath,
              mapFile: toPosixPath(mapKey || `${bundlePath}.map`),
              debugId,
            });
          }
        }

        if (records.length > 0) {
          const manifest = mergeManifest(outputDir(outputOptions), manifestFileName, records);
          const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
          if (typeof this?.emitFile === "function") {
            this.emitFile({
              type: "asset",
              fileName: manifestFileName,
              source: manifestJson,
            });
          } else {
            bundle[manifestFileName] = {
              type: "asset",
              fileName: manifestFileName,
              name: manifestFileName,
              source: manifestJson,
            };
          }
        }
      },
    },
    writeBundle(outputOptions) {
      settleManifest(outputDir(outputOptions), manifestFileName);
    },
  };
}

/**
 * Zero-dependency Vite plugin. Runs `renderChunk` before chunk content hashing
 * and `generateBundle` (`order: "pre"`) before SRI calculation.
 */
export function traceraViteSourceMapsPlugin(options = {}) {
  const hooks = createRollupCoreHooks(options);
  return {
    name: "tracera-sourcemaps",
    apply: "build",
    ...hooks,
  };
}

/**
 * Zero-dependency Rollup plugin. Runs `renderChunk` before final hashing and
 * `generateBundle` (`order: "pre"`) before downstream SRI plugins.
 */
export function traceraRollupSourceMapsPlugin(options = {}) {
  const hooks = createRollupCoreHooks(options);
  return {
    name: "tracera-sourcemaps",
    ...hooks,
  };
}

/**
 * Zero-dependency Webpack 5 plugin. Hooks `processAssets` at stage
 * `PROCESS_ASSETS_STAGE_DEV_TOOLING + 10` (510): immediately after `.map`
 * generation (500) and strictly before `SUMMARIZE` (1000) / `OPTIMIZE_HASH`
 * (2500) where Subresource Integrity plugins compute script hashes.
 */
export function traceraWebpackSourceMapsPlugin(options = {}) {
  const manifestFileName = options.manifestFileName || DEFAULT_MANIFEST_FILENAME;

  return {
    name: "TraceraSourceMapsPlugin",
    apply(compiler) {
      const Compilation = compiler?.webpack?.Compilation;
      const stage =
        (Compilation?.PROCESS_ASSETS_STAGE_DEV_TOOLING ?? 500) + 10;

      const processAssetsHandler = (compilation, assets) => {
        const assetMap = assets || compilation.assets || {};
        const assetNames = Object.keys(assetMap);
        const records = [];

        for (const assetName of assetNames) {
          const bundlePath = toPosixPath(assetName);
          if (!isJsAssetPath(bundlePath)) continue;
          const mapAssetName = `${assetName}.map`;
          const jsAsset = assetMap[assetName];
          const mapAsset = assetMap[mapAssetName];
          if (!jsAsset) continue;

          const jsCode = String(jsAsset.source());
          const mapSourceRaw = mapAsset ? String(mapAsset.source()) : null;
          const debugId =
            extractDebugIdFromCode(jsCode) ??
            (mapSourceRaw ? extractDebugIdFromSourceMap(mapSourceRaw) : null) ??
            computeDeterministicDebugId(
              `webpack\0${bundlePath}\0${jsCode}\0${mapSourceRaw ?? ""}`,
            );

          const updatedCode = injectDebugIdIntoCode(jsCode, debugId, bundlePath);
          const updatedJsSource = makeRawAssetSource(updatedCode);
          if (typeof compilation.updateAsset === "function") {
            compilation.updateAsset(assetName, updatedJsSource);
          } else {
            assetMap[assetName] = updatedJsSource;
          }

          if (mapAsset && mapSourceRaw) {
            const updatedMap = injectDebugIdIntoSourceMap(mapSourceRaw, debugId);
            const updatedMapSource = makeRawAssetSource(updatedMap);
            if (typeof compilation.updateAsset === "function") {
              compilation.updateAsset(mapAssetName, updatedMapSource);
            } else {
              assetMap[mapAssetName] = updatedMapSource;
            }
            records.push({
              bundlePath,
              mapFile: toPosixPath(mapAssetName),
              debugId,
            });
          }
        }

        if (records.length > 0) {
          const manifestJson = `${JSON.stringify(mergeManifest(compiler.outputPath, manifestFileName, records), null, 2)}\n`;
          const manifestSource = makeRawAssetSource(manifestJson);
          if (typeof compilation.emitAsset === "function") {
            compilation.emitAsset(manifestFileName, manifestSource);
          } else {
            assetMap[manifestFileName] = manifestSource;
          }
        }
      };

      compiler.hooks.thisCompilation.tap(
        "TraceraSourceMapsPlugin",
        (compilation) => {
          if (compilation?.hooks?.processAssets?.tap) {
            compilation.hooks.processAssets.tap(
              { name: "TraceraSourceMapsPlugin", stage },
              (assets) => processAssetsHandler(compilation, assets),
            );
          }
        },
      );
      compiler.hooks.afterEmit?.tap("TraceraSourceMapsPlugin", () => {
        settleManifest(compiler.outputPath, manifestFileName);
      });
    },
  };
}

/**
 * Zero-dependency esbuild plugin. Supports both `write: false` (mutating
 * `result.outputFiles` before downstream SRI hashing or writing) and on-disk
 * `outdir` / `outfile` builds.
 */
export function traceraEsbuildSourceMapsPlugin(options = {}) {
  const manifestFileName = options.manifestFileName || DEFAULT_MANIFEST_FILENAME;

  return {
    name: "tracera-sourcemaps",
    setup(build) {
      // Tells on-disk builds apart from whatever else lives in the output directory.
      if (build.initialOptions) build.initialOptions.metafile = true;
      build.onEnd((result) => {
        if (!result || (Array.isArray(result.errors) && result.errors.length > 0)) {
          return;
        }
        const initial = build.initialOptions || {};
        const workingDir = initial.absWorkingDir || process.cwd();
        const baseDir = path.resolve(
          workingDir,
          initial.outdir || (initial.outfile ? path.dirname(initial.outfile) : "."),
        );

        // Mode 1: In-memory outputFiles (`write: false`) — mutates bytes before SRI calculation.
        if (Array.isArray(result.outputFiles) && result.outputFiles.length > 0) {
          const byPath = new Map(
            result.outputFiles.map((file) => [path.resolve(file.path), file]),
          );
          const records = [];
          for (const file of result.outputFiles) {
            const absPath = path.resolve(file.path);
            const relPath = toPosixPath(path.relative(baseDir, absPath) || path.basename(absPath));
            if (!isJsAssetPath(relPath)) continue;
            const mapFile = byPath.get(`${absPath}.map`);
            const jsCode = Buffer.from(file.contents).toString("utf8");
            const mapRaw = mapFile
              ? Buffer.from(mapFile.contents).toString("utf8")
              : null;
            const debugId =
              extractDebugIdFromCode(jsCode) ??
              (mapRaw ? extractDebugIdFromSourceMap(mapRaw) : null) ??
              computeDeterministicDebugId(
                `esbuild\0${relPath}\0${jsCode}\0${mapRaw ?? ""}`,
              );

            const updatedCode = injectDebugIdIntoCode(jsCode, debugId, relPath);
            const updatedCodeBytes = new Uint8Array(Buffer.from(updatedCode, "utf8"));
            file.contents = updatedCodeBytes;
            if (Object.getOwnPropertyDescriptor(file, "text")?.writable) {
              file.text = updatedCode;
            }

            if (mapFile && mapRaw) {
              const updatedMap = injectDebugIdIntoSourceMap(mapRaw, debugId);
              const updatedMapBytes = new Uint8Array(Buffer.from(updatedMap, "utf8"));
              mapFile.contents = updatedMapBytes;
              if (Object.getOwnPropertyDescriptor(mapFile, "text")?.writable) {
                mapFile.text = updatedMap;
              }
              records.push({
                bundlePath: relPath,
                mapFile: `${relPath}.map`,
                debugId,
              });
            }
          }
          if (records.length > 0) {
            const manifestJson = `${JSON.stringify(buildDebugIdManifest(records), null, 2)}\n`;
            const manifestBytes = new Uint8Array(Buffer.from(manifestJson, "utf8"));
            result.outputFiles.push({
              path: path.join(baseDir, manifestFileName),
              contents: manifestBytes,
              hash: createHash("sha256").update(manifestBytes).digest("hex").slice(0, 12),
              text: manifestJson,
            });
          }
          return;
        }

        // Mode 2: On-disk build (`write !== false`).
        const outputs = result.metafile
          ? Object.keys(result.metafile.outputs)
          : initial.outfile
            ? [initial.outfile, `${initial.outfile}.map`]
            : null;
        if (fs.existsSync(baseDir)) {
          injectDirectorySourceMaps({
            dir: baseDir,
            manifestFileName,
            files: outputs?.map((file) => path.resolve(workingDir, file)),
          });
        }
      });
    },
  };
}

function walkFiles(directory, rootDir = directory) {
  const results = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      // Never build output: rewriting a dependency would also corrupt hard-linked package stores.
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      results.push(...walkFiles(fullPath, rootDir));
    } else if (entry.isFile()) {
      results.push({
        fullPath,
        relativePath: toPosixPath(path.relative(rootDir, fullPath)),
      });
    }
  }
  return results;
}

/**
 * Injects paired deterministic debugIds across all JS + `.map` pairs in a build
 * directory (useful for standalone MiniApp or post-build workflows) and
 * writes `tracera-debug-id-manifest.json`. `files` limits it to the given absolute paths.
 * Nothing is written unless every map can be read.
 */
export function injectDirectorySourceMaps(options) {
  const dir = path.resolve(options.dir);
  const manifestFileName = options.manifestFileName || DEFAULT_MANIFEST_FILENAME;
  const files = options.files
    ? options.files
        .filter((fullPath) => fs.existsSync(fullPath))
        .map((fullPath) => ({ fullPath, relativePath: toPosixPath(path.relative(dir, fullPath)) }))
    : walkFiles(dir);
  const fileSet = new Set(files.map((item) => item.relativePath));
  const records = [];
  const writes = [];

  for (const file of files) {
    if (!file.relativePath.endsWith(".map")) continue;
    const bundlePath = file.relativePath.slice(0, -".map".length);
    const mapRaw = fs.readFileSync(file.fullPath, "utf8");
    const hasJs = fileSet.has(bundlePath) && isJsAssetPath(bundlePath);
    const jsPath = path.join(dir, bundlePath);
    const jsRaw = hasJs ? fs.readFileSync(jsPath, "utf8") : "";

    const debugId =
      (hasJs ? extractDebugIdFromCode(jsRaw) : null) ??
      extractDebugIdFromSourceMap(mapRaw) ??
      computeDeterministicDebugId(`dir\0${bundlePath}\0${jsRaw}\0${mapRaw}`);

    if (hasJs) {
      const updatedJs = injectDebugIdIntoCode(jsRaw, debugId, bundlePath);
      if (updatedJs !== jsRaw) writes.push([jsPath, updatedJs]);
    }
    let updatedMap;
    try {
      updatedMap = injectDebugIdIntoSourceMap(mapRaw, debugId);
    } catch (error) {
      throw new Error(`Invalid source map ${file.relativePath}: ${error.message}`);
    }
    if (updatedMap !== mapRaw) writes.push([file.fullPath, updatedMap]);
    records.push({
      bundlePath,
      mapFile: file.relativePath,
      debugId,
    });
  }

  for (const [target, content] of writes) fs.writeFileSync(target, content, "utf8");

  const manifest = mergeManifest(dir, manifestFileName, records);
  if (records.length > 0) {
    fs.writeFileSync(
      path.join(dir, manifestFileName),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
  }
  return manifest;
}

// --- Zero-dependency PKZIP 2.0 streaming archive writer ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(crc, chunk) {
  if (typeof zlib.crc32 === "function") {
    return zlib.crc32(chunk, crc) >>> 0;
  }
  let current = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < chunk.length; i += 1) {
    current = CRC32_TABLE[(current ^ chunk[i]) & 0xff] ^ (current >>> 8);
  }
  return (current ^ 0xffffffff) >>> 0;
}

async function deflateFileToTemp(sourcePath) {
  const tempPath = path.join(
    os.tmpdir(),
    `tracera-zip-entry-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`,
  );
  let crc = 0;
  let uncompressedSize = 0;
  let compressedSize = 0;
  const input = fs.createReadStream(sourcePath);
  const deflater = zlib.createDeflateRaw({ level: 6 });
  const output = fs.createWriteStream(tempPath);

  await new Promise((resolve, reject) => {
    const fail = (err) => {
      input.destroy();
      deflater.destroy();
      output.destroy();
      reject(err);
    };
    input.on("error", fail);
    deflater.on("error", fail);
    output.on("error", fail);
    input.on("data", (chunk) => {
      crc = updateCrc32(crc, chunk);
      uncompressedSize += chunk.length;
    });
    deflater.on("data", (chunk) => {
      compressedSize += chunk.length;
    });
    output.on("finish", resolve);
    input.pipe(deflater).pipe(output);
  });

  return { tempPath, crc, uncompressedSize, compressedSize };
}

async function writeChunkToStream(stream, hash, buffer) {
  hash.update(buffer);
  if (!stream.write(buffer)) {
    await new Promise((resolve, reject) => {
      stream.once("drain", resolve);
      stream.once("error", reject);
    });
  }
  return buffer.length;
}

async function copyFileIntoZipStream(sourcePath, stream, hash) {
  let written = 0;
  for await (const chunk of fs.createReadStream(sourcePath)) {
    written += await writeChunkToStream(stream, hash, chunk);
  }
  return written;
}

/**
 * Creates a standard PKZIP 2.0 archive (DEFLATE) streamed to disk so large
 * sourcemap bundles never buffer the entire archive in memory.
 */
export async function createSourceMapZipArchive(options) {
  const outputPath = options.outputPath;
  const files = options.files || [];
  const inMemoryEntries = options.inMemoryEntries || [];

  const outStream = fs.createWriteStream(outputPath);
  const zipSha256 = createHash("sha256");
  const centralEntries = [];
  let offset = 0;

  const appendEntry = async (entryName, compressedPathOrBuffer, crc, uncompressedSize, compressedSize) => {
    const nameBytes = Buffer.from(toPosixPath(entryName), "utf8");
    const localHeaderOffset = offset;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // Compression method: DEFLATE
    localHeader.writeUInt16LE(0, 10); // Mod time
    localHeader.writeUInt16LE(0x0021, 12); // Mod date (1980-01-01)
    localHeader.writeUInt32LE(crc >>> 0, 14);
    localHeader.writeUInt32LE(compressedSize >>> 0, 18);
    localHeader.writeUInt32LE(uncompressedSize >>> 0, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    offset += await writeChunkToStream(outStream, zipSha256, localHeader);
    offset += await writeChunkToStream(outStream, zipSha256, nameBytes);
    if (typeof compressedPathOrBuffer === "string") {
      offset += await copyFileIntoZipStream(
        compressedPathOrBuffer,
        outStream,
        zipSha256,
      );
    } else {
      offset += await writeChunkToStream(
        outStream,
        zipSha256,
        compressedPathOrBuffer,
      );
    }

    centralEntries.push({
      nameBytes,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  };

  try {
    for (const file of files) {
      const deflated = await deflateFileToTemp(file.fullPath);
      try {
        await appendEntry(
          file.entryName,
          deflated.tempPath,
          deflated.crc,
          deflated.uncompressedSize,
          deflated.compressedSize,
        );
      } finally {
        fs.rmSync(deflated.tempPath, { force: true });
      }
    }

    for (const entry of inMemoryEntries) {
      const raw = Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(String(entry.content), "utf8");
      const crc = updateCrc32(0, raw);
      const compressed = zlib.deflateRawSync(raw, { level: 6 });
      await appendEntry(
        entry.entryName,
        compressed,
        crc,
        raw.length,
        compressed.length,
      );
    }

    const centralDirStart = offset;
    let centralDirSize = 0;
    for (const item of centralEntries) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0); // Central file header signature
      header.writeUInt16LE(20, 4); // Version made by
      header.writeUInt16LE(20, 6); // Version needed
      header.writeUInt16LE(0x0800, 8); // UTF-8 flag
      header.writeUInt16LE(8, 10); // Method: DEFLATE
      header.writeUInt16LE(0, 12); // Mod time
      header.writeUInt16LE(0x0021, 14); // Mod date
      header.writeUInt32LE(item.crc >>> 0, 16);
      header.writeUInt32LE(item.compressedSize >>> 0, 20);
      header.writeUInt32LE(item.uncompressedSize >>> 0, 24);
      header.writeUInt16LE(item.nameBytes.length, 28);
      header.writeUInt16LE(0, 30); // Extra length
      header.writeUInt16LE(0, 32); // Comment length
      header.writeUInt16LE(0, 34); // Disk number
      header.writeUInt16LE(0, 36); // Internal attrs
      header.writeUInt32LE(0, 38); // External attrs
      header.writeUInt32LE(item.localHeaderOffset >>> 0, 42);

      centralDirSize += await writeChunkToStream(outStream, zipSha256, header);
      centralDirSize += await writeChunkToStream(
        outStream,
        zipSha256,
        item.nameBytes,
      );
    }
    offset += centralDirSize;

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
    eocd.writeUInt16LE(0, 4); // Disk number
    eocd.writeUInt16LE(0, 6); // Disk with CD
    eocd.writeUInt16LE(centralEntries.length, 8);
    eocd.writeUInt16LE(centralEntries.length, 10);
    eocd.writeUInt32LE(centralDirSize >>> 0, 12);
    eocd.writeUInt32LE(centralDirStart >>> 0, 16);
    eocd.writeUInt16LE(0, 20);
    offset += await writeChunkToStream(outStream, zipSha256, eocd);

    await new Promise((resolve, reject) => {
      outStream.on("error", reject);
      outStream.end(resolve);
    });

    return {
      zipPath: outputPath,
      sizeBytes: offset,
      sha256: zipSha256.digest("hex"),
      entryCount: centralEntries.length,
    };
  } catch (error) {
    outStream.destroy();
    fs.rmSync(outputPath, { force: true });
    throw error;
  }
}

// --- Symbol Upload CLI & Programmatic Uploader ---

function normalizeApiServerUrl(rawServerUrl) {
  const trimmed = String(rawServerUrl || "").trim().replace(/\/+$/u, "");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("serverUrl must be an absolute HTTP(S) URL ending in /api");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.pathname.endsWith("/api")
  ) {
    throw new Error("serverUrl must be an absolute HTTP(S) URL ending in /api");
  }
  return `${parsed.origin}${parsed.pathname}`;
}

async function parseJsonSafe(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

function unwrapEnvelope(payload) {
  if (
    payload &&
    typeof payload === "object" &&
    "result" in payload &&
    payload.result &&
    typeof payload.result === "object"
  ) {
    return payload.result;
  }
  return payload;
}

function stripSourceMapFiles(dir, mapEntries, stripComment) {
  const deleted = [];
  for (const item of mapEntries) {
    const absMap = path.join(dir, item.mapFile);
    if (fs.existsSync(absMap)) {
      fs.rmSync(absMap, { force: true });
      deleted.push(item.mapFile);
    }
    if (stripComment) {
      const absJs = path.join(dir, item.bundlePath);
      if (fs.existsSync(absJs)) {
        const js = fs.readFileSync(absJs, "utf8");
        const stripped = js.replace(SOURCE_MAPPING_URL_PATTERN, "\n");
        if (stripped !== js) {
          fs.writeFileSync(absJs, stripped, "utf8");
        }
      }
    }
  }
  return deleted;
}

/** A map the manifest does not know would neither be uploaded nor removed from the published files. */
function assertManifestCoversMaps(dir, manifest, onWarn = console.warn) {
  const listed = new Set(manifest.entries.map((entry) => entry.mapPath));
  const unlisted = walkFiles(dir)
    .map((file) => file.relativePath)
    .filter((file) => file.endsWith(".map") && !listed.has(file));
  const isScript = (file) => isJsAssetPath(file.slice(0, -".map".length));
  const scripts = unlisted.filter(isScript);
  if (scripts.length > 0) {
    throw new Error(
      `${scripts.length} source map(s) in ${dir} are missing from the debug id manifest and would stay public: ${scripts.join(", ")}. ` +
        "Remove leftovers of earlier builds, or run `inject --dir` to include them.",
    );
  }
  const others = unlisted.filter((file) => !isScript(file));
  if (others.length > 0) {
    onWarn(
      `[tracera-sourcemaps] WARNING: ${others.length} non-script source map(s) are neither uploaded nor removed: ${others.join(", ")}`,
    );
  }
}

/**
 * Packages `.map` files + manifest into a streaming ZIP, uploads via
 * `POST /api/symbols/upload-tickets` -> `PUT /api/symbols/uploads/:ticketId` ->
 * `POST /api/symbols/uploads/:ticketId/complete` using `TRACERA_SYMBOL_KEY` (`sym_...`),
 * and strips public `.map` files ONLY after receiving a `200 { status: "committed" }`
 * immutable receipt (409 SYMBOL_ARTIFACT_IMMUTABLE indicates a different digest conflict
 * and MUST fail without stripping `.map` files).
 */
export async function uploadSourceMaps(options) {
  const serverUrl = normalizeApiServerUrl(
    options.serverUrl || process.env.TRACERA_SERVER_URL,
  );
  const symbolKey = String(
    options.symbolKey || process.env.TRACERA_SYMBOL_KEY || "",
  ).trim();
  if (!symbolKey.startsWith("sym_")) {
    throw new Error(
      "TRACERA_SYMBOL_KEY (starting with sym_) is required for symbol upload",
    );
  }
  const dir = path.resolve(options.dir);
  if (!fs.existsSync(dir)) {
    throw new Error(`Build directory does not exist: ${dir}`);
  }
  const manifestFileName = options.manifestFileName || DEFAULT_MANIFEST_FILENAME;
  const releaseVersion = String(options.releaseVersion || "").trim();
  const strip = options.strip === true;
  const stripComment = options.stripComment === true;
  // A redirect would forward the symbol key to another origin; the 3xx is reported as a failure instead.
  const fetchImpl = (url, init) =>
    (options.fetch || globalThis.fetch)(url, { ...init, redirect: "manual" });

  // Read existing manifest or build from `.map` files on disk.
  const manifestRecords = readManifestRecords(dir, manifestFileName);
  let manifest;
  if (manifestRecords) {
    manifest = buildDebugIdManifest(manifestRecords);
    assertManifestCoversMaps(dir, manifest, options.onWarn);
  } else {
    const discovered = walkFiles(dir)
      .filter((item) => item.relativePath.endsWith(".map"))
      .map((item) => {
        const raw = fs.readFileSync(item.fullPath, "utf8");
        const bundlePath = item.relativePath.slice(0, -".map".length);
        const debugId =
          extractDebugIdFromSourceMap(raw) ??
          computeDeterministicDebugId(`map\0${item.relativePath}\0${raw}`);
        return { bundlePath, mapFile: item.relativePath, debugId };
      });
    manifest = buildDebugIdManifest(discovered);
  }

  const mapEntries = manifest.entries
    .map((entry) => ({
      bundlePath: entry.bundlePath,
      mapFile: entry.mapPath,
      debugId: entry.debugId,
      fullPath: path.join(dir, entry.mapPath),
    }))
    .filter((entry) => fs.existsSync(entry.fullPath));

  if (mapEntries.length === 0) {
    throw new Error(`No .map files found to upload in ${dir}`);
  }

  const missingSourcesContent = [];
  for (const item of mapEntries) {
    try {
      const rawMap = fs.readFileSync(item.fullPath, "utf8");
      if (!hasEmbeddedSourcesContent(rawMap)) {
        missingSourcesContent.push(item.mapFile);
      }
    } catch {
      missingSourcesContent.push(item.mapFile);
    }
  }
  if (missingSourcesContent.length > 0) {
    const sample = missingSourcesContent.slice(0, 5).join(", ");
    const suffix =
      missingSourcesContent.length > 5
        ? ` (+${missingSourcesContent.length - 5} more)`
        : "";
    const warn = options.onWarn ?? console.warn;
    warn(
      `[tracera-sourcemaps] WARNING: ${missingSourcesContent.length} source map(s) lack embedded sourcesContent (${sample}${suffix}). Stack frames can still be symbolicated, but Tracera server-side codeFrame and AI read_source_slice require embedded sourcesContent.`,
    );
  }

  const bundleDebugId =
    manifest.debugIds.length === 1 && UUID_PATTERN.test(manifest.debugIds[0])
      ? manifest.debugIds[0]
      : computeDeterministicDebugId(
          `sourcemap-bundle\0${manifest.debugIds.join(",")}`,
        );

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const tempZipPath = path.join(
    os.tmpdir(),
    `tracera-sourcemaps-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.zip`,
  );

  try {
    const archive = await createSourceMapZipArchive({
      outputPath: tempZipPath,
      files: mapEntries.map((item) => ({
        entryName: item.mapFile,
        fullPath: item.fullPath,
      })),
      inMemoryEntries: [
        { entryName: "manifest.json", content: manifestJson },
        { entryName: manifestFileName, content: manifestJson },
      ],
    });

    const ticketUrl = `${serverUrl}/symbols/upload-tickets`;
    const ticketResponse = await fetchImpl(ticketUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tracera-symbol-key": symbolKey,
      },
      body: JSON.stringify({
        kind: "sourcemap_bundle",
        debugId: bundleDebugId,
        mappingId: "",
        releaseVersion,
        arch: "",
        contentType: "application/zip",
        expectedSizeBytes: archive.sizeBytes,
        sha256: archive.sha256,
      }),
    });
    const ticketPayload = await parseJsonSafe(ticketResponse);
    const ticketResult = unwrapEnvelope(ticketPayload);

    let receiptStatus = null;
    let artifactId = null;

    if (!ticketResponse.ok) {
      throw new Error(
        `Symbol upload ticket rejected (${ticketResponse.status}): ${ticketPayload?.code || ticketPayload?.message || "unknown error"}`,
      );
    } else if (ticketResult?.status === "committed") {
      receiptStatus = "committed";
      artifactId = ticketResult.artifactId || null;
    } else if (ticketResult?.status === "upload_required" && ticketResult.ticketId) {
      const encodedTicketId = encodeURIComponent(String(ticketResult.ticketId));
      const uploadUrl = `${serverUrl}/symbols/uploads/${encodedTicketId}`;
      const uploadResponse = await fetchImpl(uploadUrl, {
        method: "PUT",
        headers: {
          "content-type": "application/zip",
          "content-length": String(archive.sizeBytes),
          "x-tracera-symbol-key": symbolKey,
        },
        body: Readable.toWeb(fs.createReadStream(archive.zipPath)),
        duplex: "half",
      });
      const uploadPayload = await parseJsonSafe(uploadResponse);
      if (!uploadResponse.ok) {
        throw new Error(
          `Symbol archive upload failed (${uploadResponse.status}): ${uploadPayload?.code || uploadPayload?.message || "unknown error"}`,
        );
      }

      const completeUrl = `${serverUrl}/symbols/uploads/${encodedTicketId}/complete`;
      const completeResponse = await fetchImpl(completeUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-tracera-symbol-key": symbolKey,
        },
        body: JSON.stringify({ manifest }),
      });
      const completePayload = await parseJsonSafe(completeResponse);
      const completeResult = unwrapEnvelope(completePayload);

      if (!completeResponse.ok) {
        throw new Error(
          `Symbol upload complete failed (${completeResponse.status}): ${completePayload?.code || completePayload?.message || "unknown error"}`,
        );
      } else if (completeResult?.status === "committed") {
        receiptStatus = "committed";
        artifactId = completeResult.artifactId || null;
      } else {
        throw new Error(
          `Symbol upload did not return an immutable committed receipt: ${JSON.stringify(completePayload)}`,
        );
      }
    } else {
      throw new Error(
        `Unexpected symbol upload ticket response: ${JSON.stringify(ticketPayload)}`,
      );
    }

    // Strip public `.map` files ONLY after receiving an immutable `committed` receipt.
    const strippedMaps =
      strip && receiptStatus === "committed"
        ? stripSourceMapFiles(dir, mapEntries, stripComment)
        : [];

    return {
      status: receiptStatus,
      artifactId,
      debugId: bundleDebugId,
      debugIds: manifest.debugIds,
      sha256: archive.sha256,
      sizeBytes: archive.sizeBytes,
      uploadedMaps: mapEntries.map((item) => item.mapFile),
      strippedMaps,
      warnings: {
        missingSourcesContent,
      },
    };
  } finally {
    fs.rmSync(tempZipPath, { force: true });
  }
}

// --- CLI Entrypoint ---

function parseCliArgs(argv) {
  const booleans = { strip: "strip", "strip-comment": "stripComment" };
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const separator = token.indexOf("=");
    const name = token.slice(2, separator === -1 ? undefined : separator);
    let value = separator === -1 ? undefined : token.slice(separator + 1);
    if (Object.hasOwn(booleans, name)) {
      args[booleans[name]] = parseBooleanFlag(name, value ?? true);
      continue;
    }
    if (value === undefined) {
      i += 1;
      value = argv[i];
    }
    if (value === undefined) throw new Error(`--${name} requires a value`);
    args[name] = value;
  }
  return args;
}

async function runCli(argv) {
  const args = parseCliArgs(argv);
  const command = args._[0];
  if (command === "inject") {
    const dir = args.dir;
    if (!dir) throw new Error("--dir is required for inject");
    const manifest = injectDirectorySourceMaps({
      dir,
      manifestFileName: args.manifest || DEFAULT_MANIFEST_FILENAME,
    });
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    return;
  }
  if (command === "upload") {
    const result = await uploadSourceMaps({
      serverUrl: args["server-url"] || process.env.TRACERA_SERVER_URL,
      symbolKey: args["symbol-key"] || process.env.TRACERA_SYMBOL_KEY,
      dir: args.dir || "dist",
      releaseVersion: args.release || "",
      strip: args.strip === true,
      stripComment: args.stripComment === true,
      manifestFileName: args.manifest || DEFAULT_MANIFEST_FILENAME,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stderr.write(
    "Usage:\n" +
      "  node tools/tracera-sourcemaps.mjs inject --dir <distDir>\n" +
      "  TRACERA_SYMBOL_KEY=sym_... node tools/tracera-sourcemaps.mjs upload --server-url <https://host/api> --dir <distDir> [--release <ver>] [--strip] [--strip-comment]\n",
  );
  process.exitCode = 1;
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(
      `[tracera-sourcemaps] ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
