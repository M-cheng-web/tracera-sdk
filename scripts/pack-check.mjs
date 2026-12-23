import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pnpm } from "./pnpm.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const names = [
  "protocol",
  "browser",
  "uniapp",
  "wechat-miniapp",
  "plugin-page-spy",
  "plugin-record-screen",
];
const temporary = await mkdtemp(
  path.join(os.tmpdir(), "tracera-sdk-pack-"),
);
try {
  const tarballs = [];
  for (const directory of names) {
    execFileSync(
      ...pnpm(
        "--dir",
        path.join(root, "packages", directory),
        "pack",
        "--pack-destination",
        temporary,
      ),
      {
        cwd: root,
        stdio: "pipe",
      },
    );
  }
  for (const file of await readdir(temporary)) {
    if (!file.endsWith(".tgz")) continue;
    const tarball = path.join(temporary, file);
    tarballs.push(tarball);
    const entries = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
      .trim()
      .split(/\r?\n/u);
    for (const required of [
      "package/package.json",
      "package/README.md",
      "package/LICENSE",
      "package/NOTICE",
    ]) {
      if (!entries.includes(required))
        throw new Error(`${file} is missing ${required}`);
    }
    if (entries.some((entry) => /^package\/(?:src|test|coverage)(?:\/|$)/u.test(entry))) {
      throw new Error(`${file} contains source or test files`);
    }
    const nativeBuildCache = entries.find((entry) =>
      /^package\/(?:android|ios)\/(?:build|\.gradle|\.cxx)(?:\/|$)/u.test(entry),
    );
    if (nativeBuildCache) {
      throw new Error(`${file} contains native build cache ${nativeBuildCache}`);
    }
    const manifest = JSON.parse(
      execFileSync("tar", ["-xOzf", tarball, "package/package.json"], {
        encoding: "utf8",
      }),
    );
    const publicTargets = new Set();
    for (const field of ["main", "module", "types", "react-native"]) {
      if (typeof manifest[field] === "string") publicTargets.add(manifest[field]);
    }
    function collectExportTargets(value) {
      if (typeof value === "string") {
        publicTargets.add(value);
        return;
      }
      if (value && typeof value === "object") {
        for (const nested of Object.values(value)) collectExportTargets(nested);
      }
    }
    collectExportTargets(manifest.exports);
    if (["@tracera/protocol", "@tracera/wechat-miniapp"].includes(manifest.name)) {
      if (typeof manifest.miniprogram !== "string") {
        throw new Error(`${manifest.name} must declare a miniprogram directory`);
      }
      publicTargets.add(`./${manifest.miniprogram}/index.js`);
    }
    for (const target of publicTargets) {
      if (
        target.startsWith("./") &&
        !entries.includes(`package/${target.slice(2)}`)
      ) {
        throw new Error(`${manifest.name} publishes a missing entry: ${target}`);
      }
    }
    for (const section of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      for (const value of Object.values(manifest[section] ?? {})) {
        if (/^(?:workspace:|link:|file:)|\/Users\//.test(String(value))) {
          throw new Error(
            `${manifest.name} contains a non-publishable dependency: ${value}`,
          );
        }
      }
    }
  }
  if (tarballs.length !== names.length)
    throw new Error(
      `expected ${names.length} tarballs, found ${tarballs.length}`,
    );

  const consumer = path.join(temporary, "consumer");
  await writeFile(
    path.join(temporary, "pnpm-workspace.yaml"),
    "packages:\n  - consumer\n",
  );
  await import("node:fs/promises").then(async ({ mkdir }) => {
    await mkdir(consumer);
  });
  const dependencies = Object.fromEntries(
    tarballs.map((tarball) => {
      const manifest = JSON.parse(
        execFileSync("tar", ["-xOzf", tarball, "package/package.json"], {
          encoding: "utf8",
        }),
      );
      return [manifest.name, `file:${tarball}`];
    }),
  );
  await writeFile(
    path.join(temporary, "package.json"),
    JSON.stringify(
      {
        private: true,
        pnpm: { overrides: dependencies },
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(consumer, "package.json"),
    JSON.stringify(
      {
        private: true,
        type: "module",
        dependencies,
      },
      null,
      2,
    ),
  );
  await writeFile(
    path.join(consumer, "public-types.ts"),
    `import {
  TRACERA_CLIENT_EVENT,
  TRACERA_EVENT_NAME,
  TRACERA_EVENT_TYPE,
  type BeforeBeacon,
  type BeforeEvent,
  type ClientContextSnapshot,
  type DiagnosticSummary,
  type LocalEventMap,
  type ResolveRequestHeadersContext,
  type SdkRequestKind,
  type TraceraClient,
  type TraceraOptions,
} from "@tracera/browser";
import type { PluginEventCandidate } from "@tracera/browser/plugin";
import {
  type CollectEventV2,
  type CollectResponseV2,
} from "@tracera/protocol";
import type {
  UniAppClient,
  UniAppContextSnapshot,
  UniAppLocalEventMap,
} from "@tracera/uniapp";
import type { WeChatMiniAppClient } from "@tracera/wechat-miniapp";

declare const browser: TraceraClient;
declare const uniapp: UniAppClient;
const browserContext: ClientContextSnapshot = browser.getContext();
const uniappContext: UniAppContextSnapshot = uniapp.getContext();
const browserCapture: LocalEventMap[typeof TRACERA_CLIENT_EVENT.CAPTURE] = {
  outcome: "accepted",
  type: TRACERA_EVENT_TYPE.CUSTOM,
  name: "consumer_check",
};
const pageViewName = TRACERA_EVENT_NAME.PAGE_VIEW;
const uniappCapture: UniAppLocalEventMap["capture"] = browserCapture;
const pluginEvent: PluginEventCandidate = {
  type: TRACERA_EVENT_TYPE.CUSTOM,
  name: "consumer_check",
  data: {},
};
const collectEvent = {} as CollectEventV2;
const response: CollectResponseV2 = {
  schemaVersion: 2,
  collectionPolicy: {
    schemaVersion: 2,
    revision: 1,
    expiresAt: 1_800_000_060_000,
    basePerformanceEnabled: true,
    networkEnabled: true,
    errorEnabled: true,
    behaviorCustomEnabled: true,
    detailSessionSampleRate: 1,
    ignoredPageUrlPrefixes: [],
    ignoredHttpUrlPrefixes: [],
  },
  pluginControls: {},
};
const requestKind: SdkRequestKind = "collect";
const headerContext = {} as ResolveRequestHeadersContext;
const diagnostic = {} as DiagnosticSummary;
const beforeEvent = null as BeforeEvent | null;
const beforeBeacon = null as BeforeBeacon | null;
const miniapp = {} as WeChatMiniAppClient;
const browserOptions: TraceraOptions = {
  serverUrl: "https://example.test",
  accessKey: "key",
  requestExtensions: { deployment: "private-cloud" },
};
void [
  browserContext,
  uniappContext,
  browserCapture,
  uniappCapture,
  pluginEvent,
  collectEvent,
  pageViewName,
  response,
  requestKind,
  headerContext,
  diagnostic,
  beforeEvent,
  beforeBeacon,
  miniapp,
  browserOptions,
];
`,
  );
  await writeFile(
    path.join(consumer, "protocol-runtime.mjs"),
    `import {
  parseArtifactUploadTicketRequest,
  parseBeaconRequest,
  parseCollectControlEnvelope,
  parseCollectRequest,
} from "@tracera/protocol";

const meta = {
  sentAt: 1_800_000_000_000,
  sdkName: "detached-consumer",
  sdkVersion: "1.0.0",
  runtimePlatform: "web",
  sessionId: "session-1",
  clientId: "client-1",
};
parseCollectRequest({
  schemaVersion: 2,
  meta,
  extensions: { deployment: "private-cloud" },
  events: [{
    eventId: "event-1",
    timestamp: 1_800_000_000_000,
    type: "custom",
    name: "detached_check",
    data: {},
  }],
});
parseBeaconRequest({
  schemaVersion: 2,
  meta,
  event: {
    eventId: "event-2",
    timestamp: 1_800_000_000_000,
    type: "view",
    name: "page_end",
    pageUrl: "https://example.test/",
    viewId: "view-1",
    data: { durationMs: 1, reason: "pagehide" },
  },
});
parseCollectControlEnvelope({
  success: true,
  message: "",
  code: "SUCCESS",
  result: {
    schemaVersion: 2,
    collectionPolicy: {
      schemaVersion: 2,
      revision: 1,
      expiresAt: 1_800_000_060_000,
      basePerformanceEnabled: true,
      networkEnabled: true,
      errorEnabled: true,
      behaviorCustomEnabled: true,
      detailSessionSampleRate: 1,
      ignoredPageUrlPrefixes: [],
      ignoredHttpUrlPrefixes: [],
    },
    pluginControls: {},
  },
  timestamp: 1_800_000_000_000,
  requestId: "request-1",
}, "request-1");
parseArtifactUploadTicketRequest({
  schemaVersion: 2,
  artifactId: "artifact-1",
  artifactType: "record_screen",
  sessionId: "session-1",
  contentType: "application/json",
  sizeBytes: 1,
  sha256: "0".repeat(64),
});
`,
  );
  execFileSync(
    ...pnpm(
      "install",
      "--config.auto-install-peers=false",
      "--strict-peer-dependencies=false",
      "--ignore-scripts",
    ),
    { cwd: temporary, stdio: "inherit" },
  );
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      [
        "await import('@tracera/protocol')",
        "await import('@tracera/browser')",
        "await import('@tracera/uniapp')",
        "await import('@tracera/wechat-miniapp')",
        "await import('@tracera/plugin-page-spy')",
        "await import('@tracera/plugin-record-screen')",
      ].join(";\n"),
    ],
    { cwd: consumer, stdio: "pipe" },
  );
  execFileSync(process.execPath, ["protocol-runtime.mjs"], {
    cwd: consumer,
    stdio: "pipe",
  });
  execFileSync(
    process.execPath,
    [
      path.join(root, "node_modules", "typescript", "bin", "tsc"),
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "false",
      "--target",
      "ES2020",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--lib",
      "ES2020,DOM,DOM.Iterable",
      "public-types.ts",
    ],
    { cwd: consumer, stdio: "inherit" },
  );
  execFileSync(
    process.execPath,
    [
      "--eval",
      [
        "require('@tracera/protocol')",
        "require('@tracera/browser')",
        "require('@tracera/uniapp')",
        "require('@tracera/wechat-miniapp')",
      ].join(";\n"),
    ],
    { cwd: consumer, stdio: "pipe" },
  );
  console.log(
    `verified ${tarballs.length} publishable tarballs and a detached ESM/CJS/type/protocol consumer`,
  );
} finally {
  await rm(temporary, { recursive: true, force: true });
}
