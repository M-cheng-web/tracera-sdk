import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

function sourceFiles(directory: string): string[] {
  const absolute = resolve(root, directory);
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const path = join(absolute, entry.name);
    if (
      entry.isDirectory() &&
      !new Set(["dist", "build", "node_modules", ".gradle"]).has(entry.name)
    ) {
      return sourceFiles(relative(root, path));
    }
    if (entry.isDirectory()) return [];
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
      ? [path]
      : [];
  });
}

describe("SDK architecture boundaries", () => {
  it("keeps Browser collectors as candidate producers without queue or transport authority", () => {
    for (const file of sourceFiles("packages/browser/src/collectors")) {
      const source = readFileSync(file, "utf8");
      expect(source, relative(root, file)).not.toMatch(
        /TelemetryPipeline|SegmentedEventQueue|sendCollect|x-tracera-access-key|sendBeacon/,
      );
    }
  });

  it("keeps event stamping, queue ownership and ordinary sending in the shared pipeline", () => {
    const production = sourceFiles("packages");
    const eventStampOwners = production.filter((file) =>
      readFileSync(file, "utf8").includes('randomId("event")'),
    );
    expect(eventStampOwners.map((file) => relative(root, file))).toEqual([
      "packages/internal-core/src/pipeline.ts",
    ]);
    const sendOwners = production.filter((file) =>
      readFileSync(file, "utf8").includes("sendCollect({"),
    );
    expect(sendOwners.map((file) => relative(root, file))).toEqual([
      "packages/internal-core/src/pipeline.ts",
    ]);
  });

  it("keeps final-envelope mutation and runtime transport injection out of public APIs", () => {
    for (const file of sourceFiles("packages")) {
      const source = readFileSync(file, "utf8");
      expect(source, relative(root, file)).not.toMatch(/\bBeforeSend\b|\bbeforeSend\b/u);
    }
    const appleTransport = readFileSync(
      resolve(root, "native/apple/Sources/Tracera/Transport.swift"),
      "utf8",
    );
    const appleClient = readFileSync(
      resolve(root, "native/apple/Sources/Tracera/Client.swift"),
      "utf8",
    );
    const androidClient = readFileSync(
      resolve(
        root,
        "native/android/tracera-android/src/main/java/io/tracera/sdk/TraceraClient.kt",
      ),
      "utf8",
    );
    expect(appleTransport).not.toContain("public protocol TraceraTransport");
    expect(appleClient).not.toMatch(/public init\([^)]*transport:/su);
    expect(appleClient).not.toMatch(/\bbeforeSend\b/u);
    expect(androidClient).not.toMatch(/\bbeforeSend\b/u);
  });

  it("confines Beacon to the page-end side lane", () => {
    const owners = sourceFiles("packages").filter((file) =>
      /navigator\.sendBeacon\s*\(/.test(readFileSync(file, "utf8")),
    );
    expect(owners.map((file) => relative(root, file))).toEqual([
      "packages/browser/src/transport/page-end.ts",
    ]);
  });

  it("keeps official plugins outside internal queue and transport modules", () => {
    for (const directory of [
      "packages/plugin-page-spy/src",
      "packages/plugin-record-screen/src",
    ]) {
      for (const file of sourceFiles(directory)) {
        const source = readFileSync(file, "utf8");
        expect(source, relative(root, file)).not.toContain(
          "@tracera/internal-core",
        );
        expect(source, relative(root, file)).not.toMatch(
          /SegmentedEventQueue|sendCollect/,
        );
      }
    }
  });

  it("keeps the system Agent outside the application telemetry domain", () => {
    for (const file of sourceFiles("packages")) {
      expect(readFileSync(file, "utf8"), relative(root, file)).not.toContain(
        "agent/system",
      );
    }
    const goFiles = readdirSync(resolve(root, "agent/system"), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".go"));
    for (const entry of goFiles) {
      const file = join(entry.parentPath, entry.name);
      const source = readFileSync(file, "utf8");
      expect(source, relative(root, file)).not.toMatch(
        /@tracera\/|packages\/protocol|CollectRequestV2|schemaVersion:\s*2/,
      );
    }
  });

  it("keeps optional Android UI frameworks out of the core runtime dependency graph", () => {
    const gradle = readFileSync(
      resolve(root, "native/android/tracera-android/build.gradle.kts"),
      "utf8",
    );
    expect(gradle).toContain(
      'compileOnly("androidx.fragment:fragment-ktx:1.8.5")',
    );
    expect(gradle).toContain(
      'compileOnly("androidx.compose.runtime:runtime:1.7.8")',
    );
    expect(gradle).not.toMatch(
      /implementation\("androidx\.(?:fragment|compose)/u,
    );
  });

  it("keeps local reference templates outside workspace and release inputs", () => {
    expect(readFileSync(resolve(root, "pnpm-workspace.yaml"), "utf8")).not.toContain(
      "template",
    );
    for (const file of sourceFiles("packages")) {
      expect(readFileSync(file, "utf8"), relative(root, file)).not.toContain(
        "template/",
      );
    }
    for (const file of [
      "scripts/pack-candidate.mjs",
      "scripts/pack-check.mjs",
      "scripts/build-suite-candidate.mjs",
    ]) {
      expect(readFileSync(resolve(root, file), "utf8"), file).not.toContain(
        "template/",
      );
    }
    const viteConfig = readFileSync(resolve(root, "vite.config.ts"), "utf8");
    expect(viteConfig).toContain('entries: ["tests/browser/fixture/index.html"]');
    expect(viteConfig).toContain('deny: ["template"]');
  });

  it("builds publishable package contents before candidate packing", () => {
    const candidate = readFileSync(
      resolve(root, "scripts/pack-candidate.mjs"),
      "utf8",
    );
    expect(candidate).toContain(
      'execFileSync("pnpm", ["build"], { cwd: root, stdio: "inherit" })',
    );
    expect(candidate.indexOf('execFileSync("pnpm", ["build"]')).toBeLessThan(
      candidate.indexOf('"pack",'),
    );
  });

  it("keeps heavyweight platform toolchains out of the default CI gate", () => {
    const continuousIntegration = readFileSync(
      resolve(root, ".github/workflows/ci.yml"),
      "utf8",
    );
    expect(continuousIntegration).not.toMatch(
      /sdkmanager|setup-android|xcodebuild|pod lib lint|gradlew/u,
    );
    expect(existsSync(resolve(root, ".github/workflows/release.yml"))).toBe(
      false,
    );
  });

  it("keeps examples independently runnable with one guarded SDK lifecycle", () => {
    expect(existsSync(resolve(root, "examples/index.html"))).toBe(false);
    expect(existsSync(resolve(root, "examples/hub.ts"))).toBe(false);
    expect(existsSync(resolve(root, "vite.examples.config.ts"))).toBe(false);

    const exampleDirectories = readdirSync(resolve(root, "examples"), {
      withFileTypes: true,
    })
      .filter(
        (entry) =>
          entry.isDirectory() && entry.name !== "shared",
      )
      .map((entry) => entry.name)
      .sort();
    expect(exampleDirectories).toHaveLength(9);
    for (const directory of exampleDirectories) {
      const packageJson = JSON.parse(
        readFileSync(
          resolve(root, "examples", directory, "package.json"),
          "utf8",
        ),
      ) as { scripts?: Record<string, string> };
      expect(packageJson.scripts?.dev, directory).toBeTruthy();
      expect(packageJson.scripts?.["build:example"], directory).toBeTruthy();
      if (directory === "wechat-miniapp" || directory === "alipay-miniapp") {
        expect(
          packageJson.scripts?.["build:example"],
          directory,
        ).toContain("build-miniapp-example.mjs");
        expect(
          readFileSync(resolve(root, "examples", directory, "app.ts"), "utf8"),
          directory,
        ).toContain("createTracera");
        continue;
      }
      if (directory === "next") {
        expect(packageJson.scripts?.["build:example"], directory).toBe(
          "node ../../scripts/build-framework-example.mjs next",
        );
        expect(
          readFileSync(
            resolve(root, "examples/next/app/client-shell.tsx"),
            "utf8",
          ),
        ).toContain('"use client"');
        continue;
      }
      if (directory === "nuxt") {
        expect(packageJson.scripts?.["build:example"], directory).toBe(
          "node ../../scripts/build-framework-example.mjs nuxt",
        );
        expect(
          readFileSync(resolve(root, "examples/nuxt/app.vue"), "utf8"),
        ).toContain("mountSdkExample(");
        continue;
      }
      const entryHtml = readFileSync(
        resolve(root, "examples", directory, "index.html"),
        "utf8",
      );
      if (directory === "custom-server") {
        expect(entryHtml, directory).toContain(
          "examples/custom-server/src/index.ts",
        );
      } else {
        expect(entryHtml, directory).toContain(
          directory === "react" ? "/src/playground.tsx" : "/src/playground.ts",
        );
      }
    }

    const playground = readFileSync(
      resolve(root, "examples/shared/src/playground.ts"),
      "utf8",
    );
    expect(playground).toContain('data-action="mount"');
    expect(playground).toContain('data-action="unmount"');
    expect(playground).toContain("if (active || mounting || disposed)");
    expect(playground).toContain("void mount();");
    expect(playground).toContain('void enablePlugin("record-screen"');
    expect(playground).toContain('void enablePlugin("page-spy"');
    expect(playground).toContain("监控 - 错误");
    expect(playground).toContain("监控 - 点击事件");
    expect(playground).toContain("监控 - 请求");
    expect(playground).toContain("监控 - 资源");
    expect(playground).toContain("监控 - 页面跳转");
    expect(playground).toContain("监控 - 曝光采集");
    expect(playground).toContain("官方插件");
    expect(playground).toContain("grid-template-columns:minmax(0,7fr) minmax(270px,3fr)");
    expect(playground).toContain("TRACERA_CLIENT_EVENT.REPORT");
    expect(playground).toContain("getTraceraEventLabelZhCn(event)");
    expect(playground).toContain('data-report-card');
    expect(playground).toContain('className = "example-message info"');
    expect(playground).toContain("pendingExampleTimers");
    expect(playground).toContain("cancelExampleTasks();");
    expect(playground).toContain('data-tracera-track-id="example_click_parent"');
    expect(playground).toContain("EXAMPLE_ROUTE.assetScript");
    expect(playground).toContain('platform?: "browser" | "uniapp"');
    expect(playground).toContain("height:100%;overflow:hidden");
    expect(playground).toContain("client.getContext()");
    expect(playground).not.toContain('class="topbar"');
    expect(playground).not.toContain("toast-stack");
    expect(playground).not.toContain("data-log");
    expect(playground).not.toContain("TRACERA_CLIENT_EVENT.CAPTURE");
    expect(playground).not.toContain('data-page-link="logs"');
    expect(playground).not.toContain("仅展示普通 Collect");
    expect(playground).not.toContain("已触发发送");
    expect(playground).not.toContain("尚未触发普通 Collect 上报");
    expect(playground).not.toContain("cdn.jsdelivr.net");
    expect(playground).not.toContain("cambridgeenglish.org");
    expect(playground).not.toContain("beforeSend(request)");
    expect(playground).not.toContain("batch: {");
    expect(playground).not.toContain('data-action="batch-infinite"');
    expect(playground).not.toContain('addEventListener("beforeunload"');

    const frameworkSources: ReadonlyArray<readonly [string, string]> = [
      ["examples/svelte/src/App.svelte", '"svelte"'],
      ["examples/angular/src/playground.ts", '"@angular/core"'],
      ["examples/next/app/client-shell.tsx", '"react"'],
    ];
    for (const [file, expectedImport] of frameworkSources) {
      expect(readFileSync(resolve(root, file), "utf8"), file).toContain(
        expectedImport,
      );
    }

    const viteConfig = readFileSync(
      resolve(root, "examples/vite.config.ts"),
      "utf8",
    );
    expect(viteConfig).toContain("/tracera-example-fixtures/asset-script");
    expect(viteConfig).toContain("/tracera-example-fixtures/business-failure");
    const ports = [...viteConfig.matchAll(/:\s*(73\d{2}),/gu)].map(
      (match) => Number(match[1]),
    );
    expect(ports).toEqual([
      7300, 7305, 7306, 7307, 7308, 7309, 7310, 7311,
    ]);
    expect(new Set(ports).size).toBe(
      exampleDirectories.filter(
        (directory) => directory !== "wechat-miniapp",
      ).length,
    );
  });
});
