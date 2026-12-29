import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative as nativeRelative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");

function relative(from: string, to: string): string {
  return nativeRelative(from, to).split(sep).join("/");
}

function sourceFiles(directory: string): string[] {
  const absolute = resolve(root, directory);
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const path = join(absolute, entry.name);
    if (
      entry.isDirectory() &&
      !new Set([
        "dist",
        "miniprogram_dist",
        "build",
        "node_modules",
        ".gradle",
      ]).has(entry.name)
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
      'execFileSync(...pnpm("build"), { cwd: root, stdio: "inherit" })',
    );
    expect(candidate.indexOf('execFileSync(...pnpm("build")')).toBeLessThan(
      candidate.indexOf('"pack",'),
    );
  });

  it("keeps the open-source repo pure with only the zero-dependency custom-server reference", () => {
    expect(existsSync(resolve(root, "probes"))).toBe(false);
    expect(existsSync(resolve(root, "examples/index.html"))).toBe(false);
    expect(existsSync(resolve(root, "examples/hub.ts"))).toBe(false);
    expect(existsSync(resolve(root, "examples/vite.config.ts"))).toBe(false);
    expect(existsSync(resolve(root, "playwright-examples.config.ts"))).toBe(false);
    expect(existsSync(resolve(root, "playwright-electron.config.ts"))).toBe(false);
    expect(existsSync(resolve(root, "docs/examples.md"))).toBe(false);

    const exampleDirectories = readdirSync(resolve(root, "examples"), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(exampleDirectories).toEqual(["custom-server"]);

    const customServerSource = readFileSync(
      resolve(root, "examples/custom-server/src/index.ts"),
      "utf8",
    );
    expect(customServerSource).toContain('from "@tracera/protocol"');
    expect(existsSync(resolve(root, "examples/custom-server/package.json"))).toBe(false);
    expect(existsSync(resolve(root, "examples/custom-server/index.html"))).toBe(false);

    const workspaceYaml = readFileSync(
      resolve(root, "pnpm-workspace.yaml"),
      "utf8",
    );
    expect(workspaceYaml).toContain("- packages/*");
    expect(workspaceYaml).not.toContain("examples/*");
    expect(workspaceYaml).not.toContain("electron");
  });
});
