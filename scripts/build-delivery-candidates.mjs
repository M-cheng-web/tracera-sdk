import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const version = fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();
const output = path.join(root, ".artifacts", "delivery");
const npmRoot = path.join(root, ".artifacts", "sdk-tarballs");
const nativeRoot = path.join(root, ".artifacts", "native", version);
const agentRoot = path.join(root, ".artifacts", "agent");
const cliRoot = path.join(root, ".artifacts", "artifact-cli", version);
const sourcemapsToolPath = path.join(root, "tools", "tracera-sourcemaps.mjs");
const cliToolPath = path.join(root, "tools", "tracera-cli.mjs");
const cliBundledSkills = Object.freeze([
  "tracera-fix",
  "tracera-release-check",
  "tracera-user-trace",
]);
const sourceRevision = run("git", ["rev-parse", "HEAD"]);
const sourceDirty = run("git", ["status", "--porcelain"]).length > 0;

const applicationProfiles = Object.freeze([
  {
    target: "browser",
    label: "Web / H5（含 React / Vue / Next / Nuxt / Angular / Svelte 及 Electron Renderer）",
    packageName: "@tracera/browser",
    evidence: "browser-end-to-end",
  },
  {
    target: "uniapp",
    label: "UniApp（H5 / 微信小程序 / App）",
    packageName: "@tracera/uniapp",
    evidence: "source-protocol-build-preview",
  },
  {
    target: "wechat-miniapp",
    label: "原生微信小程序",
    packageName: "@tracera/wechat-miniapp",
    evidence: "source-protocol-build-preview",
  },
  {
    target: "wechat-minigame",
    label: "原生微信小游戏",
    packageName: "@tracera/wechat-miniapp",
    evidence: "source-protocol-build-preview",
  },
]);

function run(command, args, options = {}) {
  return String(
    execFileSync(command, args, {
      cwd: options.cwd || root,
      encoding: options.encoding ?? "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: options.stdio || "pipe",
    }) ?? "",
  ).trim();
}

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
}

function packageTarget(rootDirectory, name) {
  const segments = name.split("/");
  return path.join(rootDirectory, "node_modules", ...segments);
}

function extractTarball(file, directory) {
  fs.mkdirSync(directory, { recursive: true });
  run("tar", ["-xzf", file, "-C", directory]);
}

function packageManifestFromTarball(file) {
  return JSON.parse(run("tar", ["-xOzf", file, "package/package.json"]));
}

const npmManifest = readJson(path.join(npmRoot, "manifest.json"));
const npmPackages = new Map(
  npmManifest.packages.map((item) => {
    const file = path.join(npmRoot, item.file);
    const manifest = packageManifestFromTarball(file);
    return [item.name, { ...item, file, manifest }];
  }),
);
const sourcePackageDirectories = new Map(
  fs
    .readdirSync(path.join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const directory = path.join(root, "packages", entry.name);
      const manifestFile = path.join(directory, "package.json");
      if (!fs.existsSync(manifestFile)) return null;
      return [readJson(manifestFile).name, directory];
    })
    .filter(Boolean),
);

function collectTraceraPackages(rootPackage, includeBrowserPlugins) {
  const included = new Set();
  const pending = [rootPackage];
  if (includeBrowserPlugins) {
    pending.push("@tracera/plugin-page-spy", "@tracera/plugin-record-screen");
  }
  while (pending.length > 0) {
    const name = pending.pop();
    if (included.has(name)) continue;
    const item = npmPackages.get(name);
    if (!item) throw new Error(`TRACERA_DELIVERY_PACKAGE_MISSING:${name}`);
    included.add(name);
    for (const field of ["dependencies", "peerDependencies"]) {
      for (const dependency of Object.keys(item.manifest[field] || {})) {
        if (dependency.startsWith("@tracera/") && npmPackages.has(dependency)) {
          pending.push(dependency);
        }
      }
    }
  }
  return included;
}

function findPackageRoot(name, fromFile) {
  const require = createRequire(fromFile);
  let resolved;
  try {
    resolved = require.resolve(`${name}/package.json`);
  } catch {
    resolved = require.resolve(name);
  }
  let current = fs.statSync(resolved).isDirectory()
    ? resolved
    : path.dirname(resolved);
  while (current !== path.dirname(current)) {
    const manifestFile = path.join(current, "package.json");
    if (fs.existsSync(manifestFile)) {
      const manifest = readJson(manifestFile);
      if (manifest.name === name) return { root: current, manifest };
    }
    current = path.dirname(current);
  }
  throw new Error(`TRACERA_DELIVERY_DEPENDENCY_UNRESOLVED:${name}`);
}

function collectThirdPartyPackages(traceraPackages) {
  const packages = new Map();
  const pending = [];
  for (const name of traceraPackages) {
    const sourceDirectory = sourcePackageDirectories.get(name);
    if (!sourceDirectory) continue;
    const manifest = npmPackages.get(name).manifest;
    for (const dependency of Object.keys(manifest.dependencies || {})) {
      if (!dependency.startsWith("@tracera/")) {
        pending.push({
          name: dependency,
          from: path.join(sourceDirectory, "package.json"),
          optional: false,
        });
      }
    }
  }
  while (pending.length > 0) {
    const request = pending.pop();
    let resolved;
    try {
      resolved = findPackageRoot(request.name, request.from);
    } catch (error) {
      if (request.optional) continue;
      throw error;
    }
    const versionKey = `${request.name}@${resolved.manifest.version}`;
    const existing = packages.get(request.name);
    if (existing && existing.versionKey !== versionKey) {
      throw new Error(
        `TRACERA_DELIVERY_DEPENDENCY_VERSION_CONFLICT:${existing.versionKey}:${versionKey}`,
      );
    }
    if (existing) continue;
    packages.set(request.name, { ...resolved, versionKey });
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const dependency of Object.keys(resolved.manifest[field] || {})) {
        pending.push({
          name: dependency,
          from: path.join(resolved.root, "package.json"),
          optional: field === "optionalDependencies",
        });
      }
    }
  }
  return packages;
}

function copyPackageDirectory(source, target) {
  fs.cpSync(source, target, {
    recursive: true,
    dereference: true,
    filter(current) {
      const relative = path.relative(source, current);
      return !relative.split(path.sep).includes("node_modules");
    },
  });
}

function copyCandidatePackage(item, target) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-delivery-package-"));
  try {
    extractTarball(item.file, temporary);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(path.join(temporary, "package"), target);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function addDeliveryExport(packageRoot, manifest, exportName, packageName) {
  const directory = path.join(packageRoot, "delivery");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, `${exportName}.js`),
    `export * from ${JSON.stringify(packageName)};\n`,
  );
  fs.writeFileSync(
    path.join(directory, `${exportName}.cjs`),
    `module.exports = require(${JSON.stringify(packageName)});\n`,
  );
  fs.writeFileSync(
    path.join(directory, `${exportName}.d.ts`),
    `export * from ${JSON.stringify(packageName)};\n`,
  );
  manifest.exports[`./${exportName}`] = {
    types: `./delivery/${exportName}.d.ts`,
    import: `./delivery/${exportName}.js`,
    require: `./delivery/${exportName}.cjs`,
  };
}

function copySourceMapsTool(packageRoot, manifest) {
  if (!fs.existsSync(sourcemapsToolPath)) {
    throw new Error(`TRACERA_DELIVERY_SOURCEMAPS_TOOL_MISSING:${sourcemapsToolPath}`);
  }
  if (!fs.existsSync(cliToolPath)) {
    throw new Error(`TRACERA_DELIVERY_CLI_TOOL_MISSING:${cliToolPath}`);
  }
  const toolsDir = path.join(packageRoot, "tools");
  fs.mkdirSync(toolsDir, { recursive: true });
  const target = path.join(toolsDir, "tracera-sourcemaps.mjs");
  fs.copyFileSync(sourcemapsToolPath, target);
  fs.chmodSync(target, 0o755);
  const cliTarget = path.join(toolsDir, "tracera-cli.mjs");
  fs.copyFileSync(cliToolPath, cliTarget);
  fs.chmodSync(cliTarget, 0o755);
  for (const skillName of cliBundledSkills) {
    const srcSkill = path.join(root, "skills", skillName, "SKILL.md");
    if (!fs.existsSync(srcSkill)) {
      throw new Error(`TRACERA_DELIVERY_CLI_SKILL_MISSING:${srcSkill}`);
    }
    const dstSkillDir = path.join(packageRoot, "skills", skillName);
    fs.mkdirSync(dstSkillDir, { recursive: true });
    fs.copyFileSync(srcSkill, path.join(dstSkillDir, "SKILL.md"));
  }
  manifest.exports["./sourcemaps"] = {
    import: "./tools/tracera-sourcemaps.mjs",
  };
  manifest.exports["./cli"] = {
    import: "./tools/tracera-cli.mjs",
  };
}

function copyArtifactTools(packageRoot, integrationFile) {
  const tools = path.join(packageRoot, "tools");
  fs.mkdirSync(tools, { recursive: true });
  fs.copyFileSync(path.join(root, integrationFile), path.join(tools, path.basename(integrationFile)));
  for (const file of fs.readdirSync(cliRoot).sort()) {
    fs.copyFileSync(path.join(cliRoot, file), path.join(tools, file));
  }
}

function normalizeTimes(directory) {
  const epoch = new Date("1980-01-01T00:00:00.000Z");
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) normalizeTimes(file);
    fs.utimesSync(file, epoch, epoch);
  }
  fs.utimesSync(directory, epoch, epoch);
}

function createPackageArchive(profile, destination) {
  const rootItem = npmPackages.get(profile.packageName);
  if (!rootItem) throw new Error(`TRACERA_DELIVERY_ROOT_PACKAGE_MISSING:${profile.packageName}`);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-delivery-sdk-"));
  try {
    extractTarball(rootItem.file, temporary);
    const packageRoot = path.join(temporary, "package");
    const browserFamily =
      profile.packageName === "@tracera/browser" ||
      collectTraceraPackages(profile.packageName, false).has("@tracera/browser");
    const traceraPackages = collectTraceraPackages(
      profile.packageName,
      browserFamily,
    );
    for (const name of traceraPackages) {
      if (name === profile.packageName) continue;
      copyCandidatePackage(npmPackages.get(name), packageTarget(packageRoot, name));
    }
    const thirdPartyPackages = collectThirdPartyPackages(traceraPackages);
    for (const [name, item] of thirdPartyPackages) {
      copyPackageDirectory(item.root, packageTarget(packageRoot, name));
    }

    const manifestFile = path.join(packageRoot, "package.json");
    const manifest = readJson(manifestFile);
    manifest.description = `${manifest.description}（Tracera 本地自包含交付）`;
    manifest.dependencies = Object.fromEntries(
      [
        ...[...traceraPackages]
          .filter((name) => name !== profile.packageName)
          .map((name) => [name, npmPackages.get(name).manifest.version]),
        ...[...thirdPartyPackages].map(([name, item]) => [name, item.manifest.version]),
      ].sort(([left], [right]) => left.localeCompare(right)),
    );
    const remainingPeers = Object.fromEntries(
      Object.entries(manifest.peerDependencies || {}).filter(
        ([name]) => !traceraPackages.has(name),
      ),
    );
    if (Object.keys(remainingPeers).length > 0) manifest.peerDependencies = remainingPeers;
    else delete manifest.peerDependencies;
    delete manifest.devDependencies;
    delete manifest.optionalDependencies;
    delete manifest.scripts;
    delete manifest.publishConfig;
    manifest.bundledDependencies = Object.keys(manifest.dependencies);
    manifest.traceraDelivery = {
      schemaVersion: 1,
      target: profile.target,
      suiteVersion: version,
      sourceRevision,
      sourceDirty,
      evidence: profile.evidence,
    };
    manifest.exports = { ...(manifest.exports || {}) };
    if (traceraPackages.has("@tracera/browser") && profile.packageName !== "@tracera/browser") {
      addDeliveryExport(packageRoot, manifest, "browser", "@tracera/browser");
    }
    if (browserFamily) {
      addDeliveryExport(packageRoot, manifest, "page-spy", "@tracera/plugin-page-spy");
      addDeliveryExport(
        packageRoot,
        manifest,
        "record-screen",
        "@tracera/plugin-record-screen",
      );
    }
    copySourceMapsTool(packageRoot, manifest);
    writeJson(manifestFile, manifest);
    normalizeTimes(packageRoot);
    run("tar", ["-czf", destination, "-C", temporary, "package"]);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function collectVerifySnippet(runtimePlatform, sdkName) {
  return [
    "### Dry-Run 接入探活（`POST /api/collect-verify`）",
    "",
    "在开启真实流量上报前，先调用零写入、零配额消耗、不污染拒绝环的 `POST <serverUrl>/collect-verify` 校验凭据、License 状态、协议与能力匹配：",
    "",
    "```bash",
    "curl -sS -X POST \"${TRACERA_SERVER_URL%/}/collect-verify\" \\",
    "  -H \"Content-Type: application/json\" \\",
    "  -H \"X-Tracera-Access-Key: ${TRACERA_ACCESS_KEY}\" \\",
    "  -d '{",
    "    \"schemaVersion\": 2,",
    "    \"meta\": {",
    "      \"sentAt\": 1800000000000,",
    `      "sdkName": "${sdkName}",`,
    `      "sdkVersion": "${version}",`,
    `      "runtimePlatform": "${runtimePlatform}",`,
    "      \"sessionId\": \"session-verify-001\",",
    "      \"clientId\": \"client-verify-001\"",
    "    },",
    "    \"events\": [{",
    "      \"eventId\": \"event-verify-001\",",
    "      \"timestamp\": 1800000000000,",
    "      \"type\": \"custom\",",
    "      \"name\": \"integration_verify\",",
    "      \"data\": {}",
    "    }]",
    "  }'",
    "```",
    "",
    "确认返回 `ok: true`、`authOk: true`、`protocolErrors: []`、`capabilityIssues: []` 后再进入真实业务验收。",
  ].join("\n");
}

function multiDomainKeyMappingSection() {
  return [
    "### 多运行域 Key 映射（5 个独立运行域）",
    "",
    "| 运行域 (`runtimePlatform`) | 对应交付包 | 独立凭据来源 | 说明 |",
    "| --- | --- | --- | --- |",
    "| `web` | `tracera-sdk-browser` / UniApp H5 | `TRACERA_WEB_ACCESS_KEY` | 浏览器 SPA/MPA/Electron Renderer |",
    "| `wechat_miniapp` | `tracera-sdk-wechat-miniapp` / UniApp MP-WEIXIN | `TRACERA_WECHAT_MINIAPP_ACCESS_KEY` | 微信小程序运行域 |",
    "| `wechat_minigame` | `tracera-sdk-wechat-minigame` | `TRACERA_WECHAT_MINIGAME_ACCESS_KEY` | 微信小游戏运行域（无 DOM/Page） |",
    "| `ios` | `tracera-sdk-ios` | `TRACERA_IOS_ACCESS_KEY` | 原生 iOS/Apple 运行域 |",
    "| `android` | `tracera-sdk-android` | `TRACERA_ANDROID_ACCESS_KEY` | 原生 Android 运行域 |",
    "",
    "每个运行域必须在 Tracera 中建立独立应用；跨端代码禁止复用同一个 `accessKey`。符号表/SourceMap 上传统一使用独立的 `TRACERA_SYMBOL_KEY`（`sym_...`，请求头 `X-Tracera-Symbol-Key`）。",
  ].join("\n");
}

function applicationTargetReference(target) {
  if (target === "browser") {
    return [
      "## 离线自包含接入参考（Web / H5）",
      "",
      "### 核心离线 API 签名（`@tracera/browser`）",
      "",
      "```ts",
      "import { createTracera, type TraceraClient, type TraceraOptions } from \"@tracera/browser\";",
      "// 仅在用户明确批准现场能力后导入：",
      "import { pageSpyPlugin } from \"@tracera/browser/page-spy\";",
      "import { recordScreenPlugin } from \"@tracera/browser/record-screen\";",
      "",
      "const tracera: TraceraClient = createTracera({",
      "  serverUrl: \"https://tracera.example.com/api\",",
      "  accessKey: \"<web-access-key>\", // 或 authentication: \"custom\" + hooks.resolveRequestHeaders",
      "  environment: \"production\",",
      "  appVersion: \"1.0.0\",",
      "  integrations: { pageView: false, http: true, errors: true, performance: { navigation: true, webVitals: true, resource: false } },",
      "  hooks: {",
      "    resolvePageIdentity: ({ pathname }) => ({ key: pathname, name: pathname }),",
      "    checkRequest: (ctx) => ({ outcome: ctx.defaultOutcome }),",
      "  },",
      "});",
      "// 常用方法：track(name, data?, opts?) / reportError(err, opts?) / reportMetric(name, value, opts?)",
      "// reportPageView({ url?, route?, referrer?, attributes? }) / setUser({ id, name? } | null) / setTags(tags)",
      "// resetSession() / clickRegister(el, opts) / exposureObserve(el, opts) / use(plugin) / flush() / destroy()",
      "```",
      "",
      "### 主流框架接入模板",
      "",
      "- **React + React Router**：在应用根部创建单例，设 `integrations.pageView: false`，在路由监听 `useEffect(() => { tracera.reportPageView({ route: location.pathname }); }, [location.pathname])` 中上报 PV，在 `ErrorBoundary.componentDidCatch` 中调用 `tracera.reportError(error)`。",
      "- **Vue 3 + Vue Router**：在 `main.ts` 创建单例，设 `integrations.pageView: false`，通过 `router.afterEach((to) => tracera.reportPageView({ route: to.matched.at(-1)?.path ?? to.path }))` 统一归口 PV，在 `app.config.errorHandler` 调用 `tracera.reportError(err)`。",
      "- **Next.js（App Router / Pages Router）**：仅在 `\"use client\"` 组件的 `useEffect` 中初始化与卸载（`return () => { void tracera.destroy(); }`），严禁在 SSR/RSC 阶段调用 `createTracera`。",
      "- **Nuxt 3**：仅在 `plugins/tracera.client.ts` 中初始化，绑定 `useRouter().afterEach` 上报路由 PV 并监听 `vue:error`。",
      "- **Electron**：仅在 Renderer 进程接入 `@tracera/browser`，严禁放入 Main Process。",
      "",
      multiDomainKeyMappingSection(),
      "",
      "### SRI 兼容 SourceMap Debug ID 构建钩子与符号上传（`tools/tracera-sourcemaps.mjs`）",
      "",
      "本交付包已内置零依赖 `tools/tracera-sourcemaps.mjs`（同时暴露 `@tracera/browser/sourcemaps`）：",
      "- **SRI 安全顺序**：在 Vite / Rollup / Webpack / esbuild 插件阶段确定性注入 `//# debugId=<uuid>` 与 `.map` 的 `debugId`（发生在最终 chunk 哈希与 Subresource Integrity 摘要计算之前，避免破坏浏览器 SRI 校验）：",
      "",
      "```js",
      "// vite.config.ts / rollup.config.mjs / webpack.config.js / esbuild",
      "import {",
      "  traceraViteSourceMapsPlugin,",
      "  traceraRollupSourceMapsPlugin,",
      "  traceraWebpackSourceMapsPlugin,",
      "  traceraEsbuildSourceMapsPlugin,",
      "} from \"@tracera/browser/sourcemaps\";",
      "// Vite 示例：plugins: [traceraViteSourceMapsPlugin()]",
      "```",
      "",
      "- **CI/CD 上传与安全剥离 `.map`**：仅使用独立 `TRACERA_SYMBOL_KEY`（`sym_...`，请求头 `X-Tracera-Symbol-Key`），在收到不可变 `committed` 回执后再通过 `--strip` 清理公网 `.map`：",
      "",
      "```bash",
      "TRACERA_SYMBOL_KEY=sym_xxx node node_modules/@tracera/browser/tools/tracera-sourcemaps.mjs upload \\",
      "  --server-url https://tracera.example.com/api \\",
      "  --dir dist \\",
      "  --release 1.0.0 \\",
      "  --strip",
      "```",
      "",
      "### 域名 / TLS / CSP / 权限检查清单",
      "",
      "- 生产环境仅使用 `https://` 上报地址；若启用 CSP，需在 `connect-src` 放行 `<serverUrl>` 所在 Origin。",
      "- 上报仅发送 `X-Tracera-Access-Key`（不依赖 Cookie），CORS 服务端需允许该请求头与 `POST` 方法。",
      "- **跨域后端链路穿透（推荐）**：业务后端 API 在 CORS 响应头中增加 `Access-Control-Expose-Headers: x-request-id, traceparent` 后，Browser SDK 会自动采集响应中的 `x-request-id` 与 `traceparent`，在 Tracera 事件详情、Trace 详情与 AI/MCP 诊断中直接穿透关联后端日志。",
      "- **推荐版本标签（`tags.release`）**：初始化时传入 `tags: { release: \"<git-sha-or-semver>\" }`（或 `setTags({ release })`），与符号上传 `--release` 保持一致，便于事件详情「上报环境」摘要条直接定位发布版本。",
      "- 业务用户登录后调用 `setUser({ id, name })`，登出后调用 `setUser(null)` 并按需调用 `resetSession()`。",
      "",
      collectVerifySnippet("web", "@tracera/browser"),
    ].join("\n");
  }

  if (target === "uniapp") {
    return [
      "## 离线自包含接入参考（UniApp 多端）",
      "",
      "### 核心离线 API 签名（`@tracera/uniapp`）",
      "",
      "```ts",
      "import { createTraceraUniApp, wrapRequest, type UniAppClient, type UniAppOptions } from \"@tracera/uniapp\";",
      "// H5 端如需完整浏览器能力（Web Vitals / 录屏 / PageSpy），可按条件从 \"@tracera/uniapp/browser\" 导入 createTracera。",
      "",
      "const tracera: UniAppClient = createTraceraUniApp({",
      "  uni,",
      "  serverUrl: \"https://tracera.example.com/api\",",
      "  accessKey: resolveDomainAccessKey(), // 必须按条件编译绑定对应运行域的独立 accessKey",
      "  environment: \"production\",",
      "  appVersion: \"1.0.0\",",
      "  hooks: { resolvePageIdentity: ({ route }) => (route ? { key: route } : undefined) },",
      "});",
      "// 常用方法：track / reportError / reportMetric / reportPageView({ route }) / reportAppStartPerformance",
      "// reportPageRender / setUser / setTags / resetSession / onAppLaunch / onAppShow / onAppHide / onPageHide",
      "// wrapRequest(requestFn) / getStatus() / flush() / destroy()",
      "```",
      "",
      "### 多端条件编译与只读 `uni.request` / `wx.request` 包装模式（`wrapRequest`）",
      "",
      "```ts",
      "function resolveDomainAccessKey(): string {",
      "  // #ifdef H5",
      "  return import.meta.env.VITE_TRACERA_WEB_ACCESS_KEY;",
      "  // #endif",
      "  // #ifdef MP-WEIXIN",
      "  return import.meta.env.VITE_TRACERA_WECHAT_MINIAPP_ACCESS_KEY;",
      "  // #endif",
      "  // #ifdef APP-PLUS",
      "  return uni.getSystemInfoSync().platform === \"ios\"",
      "    ? import.meta.env.VITE_TRACERA_IOS_ACCESS_KEY",
      "    : import.meta.env.VITE_TRACERA_ANDROID_ACCESS_KEY;",
      "  // #endif",
      "}",
      "",
      "// 当微信/小程序宿主冻结 wx.request / uni.request 为只读属性（getStatus().requestInstrumentation === \"readonly_host\"）时：",
      "// 严禁强行覆盖全局对象，统一在业务请求层使用 wrapRequest 零副作用包装：",
      "export const trackedRequest = wrapRequest(tracera, uni.request.bind(uni));",
      "```",
      "",
      multiDomainKeyMappingSection(),
      "",
      "### SourceMap Debug ID 构建与上传（`tools/tracera-sourcemaps.mjs`）",
      "",
      "H5 与小程序产物均可使用包内 `node_modules/@tracera/uniapp/tools/tracera-sourcemaps.mjs`（或 `@tracera/uniapp/sourcemaps`）注入确定性 Debug ID 并使用 `TRACERA_SYMBOL_KEY` 上传：",
      "",
      "```bash",
      "TRACERA_SYMBOL_KEY=sym_xxx node node_modules/@tracera/uniapp/tools/tracera-sourcemaps.mjs upload \\",
      "  --server-url https://tracera.example.com/api \\",
      "  --dir dist/build/h5 \\",
      "  --release 1.0.0 \\",
      "  --strip",
      "```",
      "",
      "### 域名 / TLS / 权限检查清单",
      "",
      "- 微信小程序端必须在微信公众平台配置 `request合法域名`（仅允许 HTTPS TLS 1.2+）。",
      "- H5 端若需跨域采集后端 `x-request-id` / `traceparent`，请确保业务后端返回 `Access-Control-Expose-Headers: x-request-id, traceparent`；推荐在初始化时通过 `tags: { release: \"<version>\" }` 标注发布版本。",
      "- App 端使用原生产物时请同步遵守 iOS ATS 与 Android Network Security Config 约束。",
      "",
      collectVerifySnippet("wechat_miniapp", "@tracera/uniapp"),
    ].join("\n");
  }

  if (target === "wechat-miniapp") {
    return [
      "## 离线自包含接入参考（原生微信小程序）",
      "",
      "### 核心离线 API 签名（`@tracera/wechat-miniapp`）",
      "",
      "```ts",
      "import { createTraceraWeChatMiniApp, wrapRequest, type WeChatMiniAppClient } from \"@tracera/wechat-miniapp\";",
      "",
      "export const tracera: WeChatMiniAppClient = createTraceraWeChatMiniApp({",
      "  serverUrl: \"https://tracera.example.com/api\",",
      "  accessKey: \"<wechat-miniapp-access-key>\",",
      "  environment: \"production\",",
      "  appVersion: \"1.0.0\",",
      "  hooks: { resolvePageIdentity: ({ route }) => (route ? { key: route } : undefined) },",
      "});",
      "// 常用方法：onAppLaunch / onAppShow / onAppHide / reportPageView({ route, key?, name?, attributes? }) / onPageHide / reportPageRender",
      "// reportAppStartPerformance / track / reportError / addBreadcrumb / reportMetric / setUser / clearUser / optOut / optIn",
      "// setTags / resetSession / wrapRequest / flush / destroy",
      "```",
      "",
      "### 只读 `wx.request` 零副作用包装模式（`wrapRequest`）",
      "",
      "新版微信基础库可能将 `wx.request` 设为只读不可写属性；SDK 自动探测且绝不破坏宿主运行时。建议业务统一在网络封装模块显式使用 `wrapRequest`：",
      "",
      "```js",
      "// utils/http.js",
      "import { wrapRequest } from \"@tracera/wechat-miniapp\";",
      "import { tracera } from \"./tracera\";",
      "",
      "export const request = wrapRequest(tracera, wx.request.bind(wx));",
      "// 保持原 wx.request 回调、RequestTask 返回值与 abort() 语义 100% 不变。",
      "```",
      "",
      multiDomainKeyMappingSection(),
      "",
      "### SourceMap 上传（`tools/tracera-sourcemaps.mjs` + `TRACERA_SYMBOL_KEY`）",
      "",
      "```bash",
      "TRACERA_SYMBOL_KEY=sym_xxx node node_modules/@tracera/wechat-miniapp/tools/tracera-sourcemaps.mjs upload \\",
      "  --server-url https://tracera.example.com/api \\",
      "  --dir dist \\",
      "  --release 1.0.0 \\",
      "  --strip",
      "```",
      "",
      "### 微信合法域名 / TLS / 隐私检查清单",
      "",
      "- 在微信公众平台将 `<serverUrl>` 域名加入 `request合法域名`（必须 HTTPS + 有效证书链 + TLS 1.2+）。",
      "- 业务后端响应头返回 `x-request-id` / `traceparent`（H5/跨源场景同步加 `Access-Control-Expose-Headers: x-request-id, traceparent`）时，Tracera 会自动关联后端链路线索。",
      "- 不在小程序代码中硬编码 `TRACERA_SYMBOL_KEY`；认证信息仅通过 `setUser` 在登录后设置、退出后清空。",
      "",
      collectVerifySnippet("wechat_miniapp", "@tracera/wechat-miniapp"),
    ].join("\n");
  }

  if (target === "wechat-minigame") {
    return [
      "## 离线自包含接入参考（原生微信小游戏）",
      "",
      "### 核心离线 API 签名（`@tracera/wechat-miniapp` · `createTraceraWeChatMiniGame`）",
      "",
      "```ts",
      "import { createTraceraWeChatMiniGame, wrapRequest, type WeChatMiniGameClient } from \"@tracera/wechat-miniapp\";",
      "",
      "export const tracera: WeChatMiniGameClient = createTraceraWeChatMiniGame({",
      "  serverUrl: \"https://tracera.example.com/api\",",
      "  accessKey: \"<wechat-minigame-access-key>\", // 独立 wechat_minigame 应用 Key",
      "  environment: \"production\",",
      "  appVersion: \"1.0.0\",",
      "});",
      "// 小游戏无 DOM/Page 生命周期，SDK 自动监听 wx.onShow / wx.onHide、wx.onError 与内存告警。",
      "// 常用方法：onAppLaunch / onAppShow / onAppHide / reportAppStartPerformance / track / reportError / addBreadcrumb / reportMetric",
      "// setUser / clearUser / optOut / optIn / setTags / resetSession / wrapRequest / flush / destroy",
      "```",
      "",
      "### `game.js` / 引擎集成与只读 `wx.request` 包装（`wrapRequest`）",
      "",
      "```js",
      "// 在 game.js 最顶部（Cocos / Laya / Unity MiniGame 入口之前）初始化：",
      "import { createTraceraWeChatMiniGame, wrapRequest } from \"@tracera/wechat-miniapp\";",
      "export const tracera = createTraceraWeChatMiniGame({ serverUrl, accessKey });",
      "export const gameRequest = wrapRequest(tracera, wx.request.bind(wx));",
      "```",
      "",
      multiDomainKeyMappingSection(),
      "",
      "### SourceMap 上传（`tools/tracera-sourcemaps.mjs` + `TRACERA_SYMBOL_KEY`）",
      "",
      "```bash",
      "TRACERA_SYMBOL_KEY=sym_xxx node node_modules/@tracera/wechat-miniapp/tools/tracera-sourcemaps.mjs upload \\",
      "  --server-url https://tracera.example.com/api \\",
      "  --dir build/wechatgame \\",
      "  --release 1.0.0 \\",
      "  --strip",
      "```",
      "",
      "### 域名 / TLS / 权限检查清单",
      "",
      "- 在微信小游戏后台将 `<serverUrl>` 加入 `request合法域名`（HTTPS + TLS 1.2+）。",
      "- 业务后端响应头返回 `x-request-id` / `traceparent`（跨源场景同步加 `Access-Control-Expose-Headers: x-request-id, traceparent`）时，Tracera 会自动关联后端链路线索。",
      "- 小游戏应用必须使用独立的 `wechat_minigame` 类型应用 Key，禁止复用 `wechat_miniapp` 或 `web` Key。",
      "",
      collectVerifySnippet("wechat_minigame", "@tracera/wechat-miniapp"),
    ].join("\n");
  }

  if (target === "ios") {
    return [
      "## 离线自包含接入参考（原生 iOS / Apple）",
      "",
      "### 核心离线 Swift API 签名（`Tracera` · 零外网依赖静态集成）",
      "",
      "```swift",
      "import Tracera",
      "",
      "let client = try TraceraClient(options: TraceraOptions(",
      "    serverURL: URL(string: \"https://tracera.example.com/api\")!,",
      "    authentication: .tracera(accessKey: \"<ios-access-key>\"),",
      "    serviceName: \"ios-app\",",
      "    environment: \"production\"",
      "))",
      "// 常用方法：captureEvent(name:data:attributes:) / captureMetric(name:value:unit:) / capture(error:)",
      "// screenView(_:) / screenEnd(reason:) / setUser(id:name:) / setTags(_:) / resetSession()",
      "// beginHTTPRequest(url:method:) / finishHTTPRequest(_:status:...) / TraceraURLSession(client:)",
      "// await client.flush() / await client.close()",
      "```",
      "",
      "### SwiftPM / CocoaPods 离线集成与崩溃安全机制",
      "",
      "- **SwiftPM 本地包**：将解压后的 `tracera-sdk-ios-*` 放入项目内相对路径（如 `Vendor/Tracera`），通过 Xcode **Add Local...** 或 `Package.swift` `.package(path: \"Vendor/Tracera\")` 引入。`Package.swift` 已自动打包 `.copy(\"PrivacyInfo.xcprivacy\")` 与静态 `CTraceraCrash`（零外网下载依赖）。",
      "- **CocoaPods 本地 Pod**：`pod 'Tracera', :path => 'Vendor/Tracera'`。",
      "- **架构保障**：本地队列基于后台串行队列 + SQLite WAL（零主线程磁盘 I/O）；网络/429/502/503/504/SUSPENDED 错误只退避绝不删事件；崩溃上下文预冻结至 `crash-sidecar.json`（含 `crashReportId` 与完整 Mach-O `binaryImages`），下次启动在 SQLite `COMMIT` 成功后才清理崩溃文件。",
      "",
      multiDomainKeyMappingSection(),
      "",
      "### dSYM 符号上传（`tools/upload-debug-artifacts.sh` + `TRACERA_SYMBOL_KEY`）",
      "",
      "交付包 `tools/` 内置 `upload-debug-artifacts.sh` 与跨平台 `tracera-artifacts` CLI，自动提取 Mach-O UUID + 架构并通过 `TRACERA_SYMBOL_KEY`（`X-Tracera-Symbol-Key`）流式上传（无 30s 总超时限制，支持 200 MiB dSYM）：",
      "",
      "```bash",
      "# Xcode Build Phase (Run Script) 或 CI Archive 阶段：",
      "TRACERA_SERVER_URL=https://tracera.example.com/api \\",
      "TRACERA_SYMBOL_KEY=sym_xxx \\",
      "sh Vendor/Tracera/tools/upload-debug-artifacts.sh",
      "```",
      "",
      "### ATS / Privacy Manifest / 权限检查清单",
      "",
      "- 遵循 Apple App Transport Security（ATS），生产环境必须使用 HTTPS + TLS 1.2+。",
      "- `PrivacyInfo.xcprivacy` 已随 `Tracera` 资源自动合入 App Bundle，无需手动拷贝。",
      "- 业务后端响应头返回 `x-request-id` / `traceparent`（含 WebView 跨源场景配置 `Access-Control-Expose-Headers: x-request-id, traceparent`）时，可在 Tracera 事件详情与 MCP 中直接关联后端请求。",
      "",
      collectVerifySnippet("ios", "tracera-apple"),
    ].join("\n");
  }

  // android
  return [
    "## 离线自包含接入参考（原生 Android）",
    "",
    "### 核心离线 Kotlin/Java API 签名（`io.tracera:tracera-android`）",
    "",
    "```kotlin",
    "import io.tracera.sdk.*",
    "",
    "val client = TraceraClient.start(",
    "    application,",
    "    TraceraOptions(",
    "        serverUrl = \"https://tracera.example.com/api\",",
    "        accessKey = \"<android-access-key>\",",
    "        serviceName = \"android-app\",",
    "        environment = \"production\",",
    "        mappingId = BuildConfig.TRACERA_MAPPING_ID, // 或在 AndroidManifest meta-data 配置 io.tracera.MAPPING_ID",
    "    ),",
    ")",
    "// OkHttp 集成：OkHttpClient.Builder().addInterceptor(TraceraOkHttpInterceptor(client))",
    "// Fragment / Compose：TraceraFragmentIntegration.install(activity, client) / TraceraComposeScreenOwner(client, \"Screen\")",
    "// 常用方法：captureEvent / captureMetric / captureError / screenView / screenEnd / setUser / setTags / resetSession / flush / close",
    "```",
    "",
    "### 离线本地 Maven 接入（零外部 Maven 下载）",
    "",
    "将交付包解压至项目内稳定相对路径（如 `vendor/tracera`），在 `settings.gradle.kts` 增加本地仓库并在模块 `build.gradle.kts` 引入：",
    "",
    "```kotlin",
    "// settings.gradle.kts",
    "dependencyResolutionManagement {",
    "    repositories {",
    "        maven { url = uri(rootDir.resolve(\"vendor/tracera/maven\")) }",
    "    }",
    "}",
    "// app/build.gradle.kts",
    `implementation("io.tracera:tracera-android:${version}")`,
    "```",
    "",
    "- **架构保障**：本地队列基于独立后台串行线程 + SQLite WAL（零主线程磁盘 I/O）；网络/429/502/503/504/SUSPENDED 错误只退避绝不删事件；崩溃元数据预冻结至 `crash-sidecar.json`（含 `crashReportId`、`mappingId` 与 ELF `binaryImages`），下次启动在 SQLite `COMMIT` 成功后才删除原始崩溃文件。",
    "",
    "### Android 16KB 内存页双层打包条件（Google Play Android 15+ 强制要求）",
    "",
    "确保 16KB 内存页设备稳定运行需同时满足两层条件：",
    "1. **第一层（ELF `.so` 链接对齐，SDK 已内置）**：`libtracera_crash.so` 已通过 NDK r28 与 CMake 显式链接 `-Wl,-z,max-page-size=16384`、`-Wl,-z,common-page-size=16384` 与 `-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON`。",
    "2. **第二层（宿主 App APK / AAB 打包对齐，宿主项目必须确认）**：",
    "   - 使用 **AGP 8.5.1+** 并在宿主 `app/build.gradle.kts` 设置 `android { packaging { jniLibs { useLegacyPackaging = false } } }`（等价于 `AndroidManifest.xml` 中 `android:extractNativeLibs=\"false\"`），确保 `.so` 以未压缩方式打包；",
    "   - AAB 由 Play / bundletool 自动按 16KB 页对齐；直接分发 APK 时须使用 Android Build-Tools 35+ 的 `zipalign -P 16 -p 4` 对齐后再签名（`apksigner`）。",
    "",
    multiDomainKeyMappingSection(),
    "",
    "### R8/ProGuard `mapping.txt` 与 NDK `.so` 符号上传（`tools/tracera-artifacts.gradle.kts` + `TRACERA_SYMBOL_KEY`）",
    "",
    "- 业务后端响应头返回 `x-request-id` / `traceparent`（WebView 跨源场景同步加 `Access-Control-Expose-Headers: x-request-id, traceparent`）时，可在 Tracera 事件详情与 MCP 中直接关联后端请求。",
    "",
    "```bash",
    "# 在 app/build.gradle.kts 引入 apply(from = \"../vendor/tracera/tools/tracera-artifacts.gradle.kts\")",
    "TRACERA_SERVER_URL=https://tracera.example.com/api \\",
    "TRACERA_SYMBOL_KEY=sym_xxx \\",
    "TRACERA_RELEASE_VERSION=1.0.0 \\",
    "./gradlew uploadTraceraReleaseArtifacts",
    "```",
    "",
    "CLI 自动提取 R8 `# pg_map_id:`（`mappingId`）与 ELF `NT_GNU_BUILD_ID` + ABI，通过 `X-Tracera-Symbol-Key` 流式上传（支持 200 MiB，无 30s 总超时限制）。",
    "",
    "### 域名 / TLS / 权限检查清单",
    "",
    "- 确认 `AndroidManifest.xml` 声明 `android.permission.INTERNET` 与 `android.permission.ACCESS_NETWORK_STATE`。",
    "- 生产环境仅使用 HTTPS TLS 1.2+，不建议全局放开 `usesCleartextTraffic=\"true\"`。",
    "",
    collectVerifySnippet("android", "tracera-android"),
  ].join("\n");
}

function agentTargetReference(target, artifactFile) {
  const isWindows = target.startsWith("windows-");
  const isDarwin = target.startsWith("darwin-");
  const installCommands = isWindows
    ? [
        "```powershell",
        `Expand-Archive -Path .\\${artifactFile} -DestinationPath .\\tracera-agent-pkg -Force`,
        "# 首次安装（Enrollment Key 通过 0600 凭据文件或标准输入传入，严禁命令行明文参数）：",
        "$env:TRACERA_ENROLLMENT_KEY | .\\tracera-agent-pkg\\windows-lifecycle.ps1 install `",
        "  -ServerUrl \"https://tracera.example.com\" `",
        "  -AccessKeyStdin",
        "# 若自部署于私网/回环且需明文 HTTP（仅限私网 CIDR）：追加 -AllowInsecureHttp",
        "# 若使用企业私有 CA：追加 -CaCert \"C:\\ProgramData\\tracera-agent\\ca.pem\"",
        "# 升级（自动复用已有 profile.json 与身份，无需重新输入 Key）：",
        ".\\tracera-agent-pkg\\windows-lifecycle.ps1 upgrade",
        "# 状态检查与卸载（普通卸载保留身份目录，显式加 -Purge 才清理）：",
        ".\\tracera-agent-pkg\\windows-lifecycle.ps1 status",
        ".\\tracera-agent-pkg\\windows-lifecycle.ps1 uninstall",
        "```",
      ].join("\n")
    : isDarwin
      ? [
          "```bash",
          `tar -xzf ${artifactFile}`,
          "# 首次安装（Enrollment Key 通过 stdin 或 0600 凭据文件传入，严禁命令行参数）：",
          "printf '%s\\n' \"$TRACERA_ENROLLMENT_KEY\" | sudo ./darwin-lifecycle.sh install \\",
          "  --server-url https://tracera.example.com \\",
          "  --access-key-stdin",
          "# 私有 CA / 显式代理 / 私网明文例外（按需追加）：",
          "#   --ca-cert /etc/tracera-agent/ca.pem",
          "#   --proxy-url http://10.0.0.2:3128",
          "#   --allow-insecure-http   # 仅限私网/回环地址",
          "# 升级（自动复用已有 profile.json 与本机指纹身份，无需重新输入 Key）：",
          "sudo ./darwin-lifecycle.sh upgrade",
          "# 校验与卸载（普通卸载保留身份目录，显式 --purge 才清理）：",
          "sudo ./darwin-lifecycle.sh status",
          "sudo ./darwin-lifecycle.sh uninstall",
          "```",
        ].join("\n")
      : [
          "```bash",
          `tar -xzf ${artifactFile}`,
          "# 首次安装（Enrollment Key 通过 stdin 或 0600 凭据文件传入，严禁命令行参数）：",
          "printf '%s\\n' \"$TRACERA_ENROLLMENT_KEY\" | sudo ./install.sh \\",
          "  --server-url https://tracera.example.com \\",
          "  --access-key-stdin",
          "# 或使用 0600 凭据文件：sudo ./install.sh --server-url https://tracera.example.com --access-key-file /root/.tracera-enroll.key",
          "# 私有 CA / 显式代理 / 私网明文例外（按需追加）：",
          "#   --ca-cert /etc/tracera-agent/ca.pem",
          "#   --proxy-url http://10.0.0.2:3128",
          "#   --allow-insecure-http   # 仅限私网/回环地址",
          "# 升级（自动复用已有 profile.json 与身份目录，无需重新输入 Key）：",
          "sudo ./install.sh --upgrade",
          "# 验证与卸载：",
          "sudo ./verify-install.sh",
          "sudo ./install.sh --uninstall",
          "```",
        ].join("\n");

  return [
    `## 离线自包含运维参考（${target}）`,
    "",
    "### 官方安装 / 升级 / 校验 / 卸载命令",
    "",
    installCommands,
    "",
    "### 安全、网络与 TLS 核对清单",
    "",
    "- **协议与防劫持**：默认仅允许 `https://` 与 `wss://`，Bootstrap 阶段严禁任何 HTTP 3xx 重定向并严格绑定原始 Origin。",
    "- **私网明文规则（`--allow-insecure-http`）**：仅允许指向私网/回环网段（`127.0.0.0/8`、`::1`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`fc00::/7`、`fe80::/10`）；启用后写入 `0600` `profile.json`（`allowInsecureHttp: true`）并在 WebSocket 建连附带 `X-Tracera-Allow-Insecure-Http: true`。",
    "- **共享 CA 与显式代理**：`--ca-cert` 同时注入 Bootstrap HTTP 客户端与 WebSocket Dialer；代理仅响应显式 `--proxy-url` 或 `TRACERA_AGENT_PROXY_URL`，不隐式读取系统 `HTTP_PROXY`/`ALL_PROXY`。",
    "- **凭据隔离与无感升级**：仅允许 `--access-key-stdin` 或 `0600` `--access-key-file` 传入 Enrollment Key；升级流程自动复用现有 `profile.json`，避免重复录入密钥。",
    "- **双向容错与容器 TLS**：收到未知服务端控制动作时返回结构化 `unsupported_action` 响应帧而不异常断开连接；远程 `https://` Docker 端点强制 TLS 校验。",
    "- **域隔离边界**：系统主机 Agent 独立于任何应用 SDK（Web/小程序/小游戏/iOS/Android），不与前端应用建立归属关系。",
  ].join("\n");
}

function renderSkill(source, details) {
  let skill = fs.readFileSync(source, "utf8");
  skill = skill.replace(/^name: .+$/mu, `name: ${details.skillName}`);
  skill = skill.replace(
    /^description: .+$/mu,
    `description: ${details.description}`,
  );
  skill = skill.replace(/^# .+$/mu, `# ${details.title}`);
  const target = [
    "",
    "## 已绑定交付目标",
    "",
    `- 目标：${details.label}`,
    `- 同目录制品：\`${details.artifactFile}\``,
    ...(details.packageName ? [`- 安装包名：\`${details.packageName}\``] : []),
    ...(details.entrypoints || []).map((item) => `- ${item}`),
    `- 当前证据等级：\`${details.evidence}\``,
    "",
  ].join("\n");
  skill = skill.replace(/^(# .+\n)/mu, `$1${target}`);
  if (details.offlineReference) {
    skill = `${skill.trimEnd()}\n\n${details.offlineReference.trim()}\n`;
  }
  return skill;
}

function createZip(destination, artifact, skill) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-delivery-zip-"));
  try {
    const artifactTarget = path.join(temporary, path.basename(artifact));
    const skillTarget = path.join(temporary, "SKILL.md");
    fs.copyFileSync(artifact, artifactTarget);
    fs.writeFileSync(skillTarget, skill, { mode: 0o644 });
    fs.chmodSync(artifactTarget, 0o644);
    normalizeTimes(temporary);
    fs.rmSync(destination, { force: true });
    run("zip", ["-X", "-9", "-q", destination, path.basename(artifact), "SKILL.md"], {
      cwd: temporary,
    });
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function artifactEntry(base, file, details) {
  return {
    ...details,
    file: path.relative(base, file).split(path.sep).join("/"),
    version,
    bytes: fs.statSync(file).size,
    sha256: sha256(file),
  };
}

function buildApplicationDeliveries(stage, entries) {
  const skillSource = path.join(root, "skills", "application-sdk", "SKILL.md");
  for (const profile of applicationProfiles) {
    const targetDirectory = path.join(stage, "applications");
    fs.mkdirSync(targetDirectory, { recursive: true });
    const sdkFile = path.join(
      targetDirectory,
      `tracera-sdk-${profile.target}-${version}.tgz`,
    );
    createPackageArchive(profile, sdkFile);
    const zip = path.join(
      targetDirectory,
      `tracera-sdk-${profile.target}-${version}.zip`,
    );
    const entrypoints = [
      `内置零依赖 SourceMap 工具：\`node_modules/${profile.packageName}/tools/tracera-sourcemaps.mjs\`（导出 \`${profile.packageName}/sourcemaps\`）`,
    ];
    const closure = collectTraceraPackages(profile.packageName, false);
    if (closure.has("@tracera/browser") && profile.packageName !== "@tracera/browser") {
      entrypoints.push(`Browser Client 从 \`${profile.packageName}/browser\` 导入`);
    }
    if (closure.has("@tracera/browser") || profile.packageName === "@tracera/browser") {
      entrypoints.push(
        `可选 PageSpy/录屏仅在批准后从 \`${profile.packageName}/page-spy\` 与 \`${profile.packageName}/record-screen\` 导入`,
      );
    }
    const skill = renderSkill(skillSource, {
      skillName: `tracera-sdk-${profile.target}`,
      description: `扫描现有项目，并在确认后接入或升级同目录 ${profile.label} Tracera SDK。`,
      title: `Tracera SDK · ${profile.label}`,
      label: profile.label,
      artifactFile: path.basename(sdkFile),
      packageName: profile.packageName,
      evidence: profile.evidence,
      entrypoints,
      offlineReference: applicationTargetReference(profile.target),
    });
    createZip(zip, sdkFile, skill);
    fs.rmSync(sdkFile, { force: true });
    entries.push(
      artifactEntry(stage, zip, {
        kind: "application-sdk",
        target: profile.target,
        packageName: profile.packageName,
        embeddedArtifact: path.basename(sdkFile),
        skillName: `tracera-sdk-${profile.target}`,
        evidence: profile.evidence,
      }),
    );
  }
}

function createNativeArtifact(target, destination) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), `tracera-${target}-sdk-`));
  const rootName = `tracera-sdk-${target}-${version}`;
  const packageRoot = path.join(temporary, rootName);
  fs.mkdirSync(packageRoot, { recursive: true });
  try {
    if (target === "ios") {
      extractTarball(path.join(nativeRoot, `tracera-apple-${version}.tar.gz`), packageRoot);
      copyArtifactTools(packageRoot, "integrations/apple/upload-debug-artifacts.sh");
    } else {
      fs.cpSync(path.join(nativeRoot, "maven"), path.join(packageRoot, "maven"), {
        recursive: true,
      });
      fs.copyFileSync(path.join(root, "LICENSE"), path.join(packageRoot, "LICENSE"));
      const androidNotice = path.join(root, "native", "android", "NOTICE");
      fs.copyFileSync(
        fs.existsSync(androidNotice) ? androidNotice : path.join(root, "NOTICE"),
        path.join(packageRoot, "NOTICE"),
      );
      copyArtifactTools(
        packageRoot,
        "integrations/android/tracera-artifacts.gradle.kts",
      );
    }
    normalizeTimes(packageRoot);
    run("tar", ["-czf", destination, "-C", temporary, rootName]);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function buildNativeDeliveries(stage, entries) {
  const skillSource = path.join(root, "skills", "application-sdk", "SKILL.md");
  for (const profile of [
    { target: "ios", label: "原生 iOS / Apple", evidence: "source-protocol-build-preview" },
    { target: "android", label: "原生 Android", evidence: "source-protocol-build-preview" },
  ]) {
    const targetDirectory = path.join(stage, "applications");
    fs.mkdirSync(targetDirectory, { recursive: true });
    const sdkFile = path.join(
      targetDirectory,
      `tracera-sdk-${profile.target}-${version}.tar.gz`,
    );
    createNativeArtifact(profile.target, sdkFile);
    const zip = path.join(
      targetDirectory,
      `tracera-sdk-${profile.target}-${version}.zip`,
    );
    const skill = renderSkill(skillSource, {
      skillName: `tracera-sdk-${profile.target}`,
      description: `扫描现有项目，并在确认后接入或升级同目录 ${profile.label} Tracera SDK。`,
      title: `Tracera SDK · ${profile.label}`,
      label: profile.label,
      artifactFile: path.basename(sdkFile),
      evidence: profile.evidence,
      entrypoints: [
        "SDK 制品内同时包含目标平台符号上传集成脚本与各构建主机 `tracera-artifacts` CLI（使用 `TRACERA_SYMBOL_KEY`）",
      ],
      offlineReference: applicationTargetReference(profile.target),
    });
    createZip(zip, sdkFile, skill);
    fs.rmSync(sdkFile, { force: true });
    entries.push(
      artifactEntry(stage, zip, {
        kind: "application-sdk",
        target: profile.target,
        embeddedArtifact: path.basename(sdkFile),
        skillName: `tracera-sdk-${profile.target}`,
        evidence: profile.evidence,
      }),
    );
  }
}

function buildAgentDeliveries(stage, entries) {
  const skillSource = path.join(root, "skills", "system-agent", "SKILL.md");
  const agentManifest = readJson(path.join(agentRoot, "manifest.json"));
  const targetDirectory = path.join(stage, "agents");
  fs.mkdirSync(targetDirectory, { recursive: true });
  for (const artifact of agentManifest.artifacts) {
    const platform = `${artifact.os}/${artifact.arch}`;
    const target = `${artifact.os}-${artifact.arch}`;
    const agentFile = path.join(targetDirectory, artifact.file);
    fs.copyFileSync(path.join(agentRoot, artifact.file), agentFile);
    const zip = path.join(
      targetDirectory,
      `tracera-system-agent-${target}-${version}.zip`,
    );
    const skill = renderSkill(skillSource, {
      skillName: `tracera-system-agent-${target}`,
      description: `扫描 ${platform} 目标主机，并在确认后安装、升级、卸载或排查同目录 Tracera Agent。`,
      title: `Tracera System Agent · ${platform}`,
      label: `系统监控 Agent ${platform}`,
      artifactFile: path.basename(agentFile),
      evidence: artifact.evidence || "artifact-and-declared-platform-evidence",
      offlineReference: agentTargetReference(target, path.basename(agentFile)),
    });
    createZip(zip, agentFile, skill);
    fs.rmSync(agentFile, { force: true });
    entries.push(
      artifactEntry(stage, zip, {
        kind: "system-agent",
        target,
        platform,
        embeddedArtifact: artifact.file,
        skillName: `tracera-system-agent-${target}`,
        evidence: artifact.evidence || "artifact-and-declared-platform-evidence",
      }),
    );
  }
}

const stage = fs.mkdtempSync(path.join(os.tmpdir(), "tracera-delivery-candidates-"));
try {
  const entries = [];
  buildApplicationDeliveries(stage, entries);
  buildNativeDeliveries(stage, entries);
  buildAgentDeliveries(stage, entries);
  writeJson(path.join(stage, "manifest.json"), {
    schemaVersion: 1,
    suiteVersion: version,
    sourceRepository: "https://github.com/M-cheng-web/tracera-sdk",
    sourceRevision,
    sourceDirty,
    artifacts: entries.sort((left, right) => left.file.localeCompare(right.file)),
  });
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.renameSync(stage, output);
  run(process.execPath, ["scripts/verify-delivery-candidates.mjs", output], {
    stdio: "inherit",
  });
  process.stdout.write(`${output}\n`);
} catch (error) {
  fs.rmSync(stage, { recursive: true, force: true });
  throw error;
}
