import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const source = (path: string) => [join(root, "packages", path)];

/** Import paths that customers can use, mapped to the sources behind them. */
const DELIVERED_PATHS = {
  "@tracera/browser": source("browser/src/index.ts"),
  "@tracera/browser/plugin": source("browser/src/plugin.ts"),
  "@tracera/browser/page-spy": source("plugin-page-spy/src/index.ts"),
  "@tracera/browser/record-screen": source("plugin-record-screen/src/index.ts"),
  "@tracera/uniapp": source("uniapp/src/index.ts"),
  "@tracera/uniapp/browser": source("browser/src/index.ts"),
  "@tracera/uniapp/page-spy": source("plugin-page-spy/src/index.ts"),
  "@tracera/uniapp/record-screen": source("plugin-record-screen/src/index.ts"),
  "@tracera/wechat-miniapp": source("wechat-miniapp/src/index.ts"),
  "@tracera/protocol": source("protocol/src/index.ts"),
};
const INTERNAL_PATHS = {
  "@tracera/internal-core": source("internal-core/src/index.ts"),
  "@tracera/miniapp-core": source("miniapp-core/src/index.ts"),
};
const DELIVERY_SCRIPT = "scripts/build-delivery-candidates.mjs";

function typeErrors(snippets: ReadonlyMap<string, string>): string[] {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    paths: { ...DELIVERED_PATHS, ...INTERNAL_PATHS },
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    types: [],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const files = new Map(
    [...snippets].map(([name, text], index) => [
      join(root, `__snippet_${index}.ts`).replaceAll("\\", "/"),
      { name, text },
    ]),
  );
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.fileExists = (path) => files.has(path) || fileExists(path);
  host.readFile = (path) => files.get(path)?.text ?? readFile(path);
  host.getSourceFile = (path, language, ...rest) => {
    const snippet = files.get(path);
    return snippet
      ? ts.createSourceFile(path, snippet.text, language, true)
      : getSourceFile(path, language, ...rest);
  };
  const program = ts.createProgram([...files.keys()], options, host);
  return [...files].flatMap(([path, { name }]) => {
    const file = program.getSourceFile(path);
    return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map(
      (item) => `${name}: ${ts.flattenDiagnosticMessageText(item.messageText, "\n")}`,
    );
  });
}

function traceraImports(text: string): string {
  return [...text.matchAll(/^import\s[^;]*?from\s"@tracera\/[^"]+";/gmu)]
    .map(([statement]) => statement)
    // The source map helper is plain JavaScript that the delivery adds.
    .filter((statement) => !statement.includes("/sourcemaps"))
    .join("\n");
}

/** Joins the string literals of the delivery script that form its code blocks. */
function deliveryText(): string {
  const lines = readFileSync(join(root, DELIVERY_SCRIPT), "utf8")
    .split("\n")
    .map((line) => /^\s+("(?:[^"\\]|\\.)*"),$/u.exec(line)?.[1])
    .filter((literal) => literal !== undefined)
    .map((literal) => JSON.parse(literal) as string);
  return lines.join("\n");
}

function deliverySnippets(lang = "ts"): string[] {
  const pattern = new RegExp(`^\`\`\`${lang}\\n([\\s\\S]*?)^\`\`\`$`, "gmu");
  return [...deliveryText().matchAll(pattern)].map((match) => match[1]!);
}

function extractSwiftTraceraOptionsParams(): Set<string> {
  const source = readFileSync(
    join(root, "native/apple/Sources/Tracera/Client.swift"),
    "utf8",
  );
  const structStart = source.indexOf("public struct TraceraOptions:");
  const initStart = source.indexOf("public init(", structStart);
  const initEnd = source.indexOf(") {", initStart);
  const block = source.slice(initStart, initEnd);
  return new Set(
    [...block.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/gmu)].map(
      (match) => match[1]!,
    ),
  );
}

function extractKotlinTraceraOptionsParams(): Set<string> {
  const source = readFileSync(
    join(
      root,
      "native/android/tracera-android/src/main/java/io/tracera/sdk/TraceraClient.kt",
    ),
    "utf8",
  );
  const start = source.indexOf("data class TraceraOptions");
  const end = source.indexOf("\n)", start);
  const block = source.slice(start, end);
  return new Set(
    [...block.matchAll(/\bval\s+([A-Za-z_][A-Za-z0-9_]*)\s*:/gu)].map(
      (match) => match[1]!,
    ),
  );
}

describe("published integration examples", () => {
  it("import only delivered paths and existing names", () => {
    const documents = [
      "README.md",
      ...readdirSync(join(root, "docs")).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`),
      ...readdirSync(join(root, "skills")).map((name) => `skills/${name}/SKILL.md`),
    ];
    const snippets = new Map<string, string>();
    for (const document of documents) {
      const text = readFileSync(join(root, document), "utf8");
      for (const [index, block] of [...text.matchAll(/^```[a-z]*\n([\s\S]*?)^```$/gmu)].entries()) {
        const imports = traceraImports(block[1]!);
        if (imports) snippets.set(`${document}#${index}`, imports);
      }
    }
    for (const [index, snippet] of deliverySnippets("ts").entries()) {
      const imports = traceraImports(snippet);
      if (imports) snippets.set(`${DELIVERY_SCRIPT}#${index}`, imports);
    }
    expect(snippets.size).toBeGreaterThan(10);
    expect(typeErrors(snippets)).toEqual([]);
  }, 60_000);

  it("offline Browser reference type-checks", () => {
    const snippet = deliverySnippets("ts").find((text) => text.includes('from "@tracera/browser"'));
    expect(snippet).toBeDefined();
    expect(typeErrors(new Map([["browser", snippet!]]))).toEqual([]);
  }, 60_000);

  it("offline iOS and Android references match real native options, public APIs, and upload scripts", () => {
    const text = deliveryText();

    // Swift TraceraOptions arguments must all exist in Client.swift
    const swiftParams = extractSwiftTraceraOptionsParams();
    expect(swiftParams.has("serverURL")).toBe(true);
    expect(swiftParams.has("serviceName")).toBe(false);
    const swiftBlock = deliverySnippets("swift").find((snippet) =>
      snippet.includes("TraceraOptions("),
    );
    expect(swiftBlock).toBeDefined();
    const swiftOptionsMatch = /TraceraOptions\(([\s\S]*?)\)\)/u.exec(swiftBlock!);
    expect(swiftOptionsMatch).not.toBeNull();
    const usedSwiftParams = [
      ...swiftOptionsMatch![1]!.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/gmu),
    ].map((match) => match[1]!);
    expect(usedSwiftParams.length).toBeGreaterThanOrEqual(3);
    for (const param of usedSwiftParams) {
      expect(swiftParams.has(param), `unknown Swift TraceraOptions param: ${param}`).toBe(true);
    }

    // Kotlin TraceraOptions arguments must all exist in TraceraClient.kt
    const kotlinParams = extractKotlinTraceraOptionsParams();
    expect(kotlinParams.has("serverUrl")).toBe(true);
    expect(kotlinParams.has("serviceName")).toBe(false);
    const kotlinBlock = deliverySnippets("kotlin").find((snippet) =>
      snippet.includes("TraceraOptions("),
    );
    expect(kotlinBlock).toBeDefined();
    const kotlinOptionsMatch = /TraceraOptions\(([\s\S]*?)\n\s*\)/u.exec(kotlinBlock!);
    expect(kotlinOptionsMatch).not.toBeNull();
    const usedKotlinParams = [
      ...kotlinOptionsMatch![1]!.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/gmu),
    ].map((match) => match[1]!);
    expect(usedKotlinParams.length).toBeGreaterThanOrEqual(4);
    for (const param of usedKotlinParams) {
      expect(kotlinParams.has(param), `unknown Kotlin TraceraOptions param: ${param}`).toBe(true);
    }
    // Compose integration must reference the public composable, never the internal owner class
    const optionalUiSource = readFileSync(
      join(
        root,
        "native/android/tracera-android/src/main/java/io/tracera/sdk/OptionalUiIntegrations.kt",
      ),
      "utf8",
    );
    expect(optionalUiSource).toContain("internal class TraceraComposeScreenOwner");
    expect(optionalUiSource).toContain("fun TraceraComposeScreen(");
    expect(kotlinBlock).toContain("TraceraComposeScreen(");
    expect(kotlinBlock).not.toContain("TraceraComposeScreenOwner");

    // Android Gradle tasks and env vars in offline SKILL.md must match tracera-artifacts.gradle.kts
    const gradleSource = readFileSync(
      join(root, "integrations/android/tracera-artifacts.gradle.kts"),
      "utf8",
    );
    const registeredGradleTasks = new Set(
      [...gradleSource.matchAll(/tasks\.register<Exec>\("([^"]+)"\)/gu)].map(
        (match) => match[1]!,
      ),
    );
    expect(registeredGradleTasks).toEqual(
      new Set(["uploadTraceraReleaseMapping", "uploadTraceraReleaseNativeSymbols"]),
    );
    const invokedTasks = [...text.matchAll(/\.\/gradlew\s+([A-Za-z0-9_:.-]+)/gu)].map(
      (match) => match[1]!,
    );
    expect(invokedTasks.length).toBeGreaterThanOrEqual(2);
    for (const task of invokedTasks) {
      expect(registeredGradleTasks.has(task), `unknown Gradle task in delivery SKILL.md: ${task}`).toBe(true);
    }
    expect(text).not.toContain("uploadTraceraReleaseArtifacts");
    expect(text).not.toContain("TRACERA_RELEASE_VERSION");
    for (const envVar of [
      "TRACERA_SERVER_URL",
      "TRACERA_SYMBOL_KEY",
      "TRACERA_APPLICATION_ID",
      "TRACERA_APPLICATION_VERSION",
      "TRACERA_BUILD_NUMBER",
      "TRACERA_ANDROID_NATIVE_SYMBOLS_DIR",
    ]) {
      expect(gradleSource).toContain(`"${envVar}"`);
      expect(text).toContain(envVar);
    }
    expect(gradleSource).toContain("resolveTraceraArtifactsCli()");
  });

  it("upload-debug-artifacts.sh auto-detects sibling tracera-artifacts binary and honors explicit override", () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "tracera-apple-upload-test-"));
    try {
      const scriptPath = join(tmp, "upload-debug-artifacts.sh");
      copyFileSync(join(root, "integrations/apple/upload-debug-artifacts.sh"), scriptPath);
      chmodSync(scriptPath, 0o755);

      const hostOs = process.platform === "darwin" ? "darwin" : "linux";
      const hostArch = process.arch === "arm64" ? "arm64" : "amd64";
      const logFile = join(tmp, "invocations.log");
      const bundledCli = join(tmp, `tracera-artifacts-${hostOs}-${hostArch}`);
      writeFileSync(
        bundledCli,
        `#!/bin/sh\nprintf 'BUNDLED:%s\\n' "$*" >> "${logFile}"\n`,
        { mode: 0o755 },
      );

      const baseEnv = {
        PATH: process.env.PATH || "/usr/bin:/bin",
        TRACERA_SERVER_URL: "https://tracera.example.com/api",
        TRACERA_SYMBOL_KEY: "sym_test_key",
        DWARF_DSYM_FOLDER_PATH: tmp,
        DWARF_DSYM_FILE_NAME: "App.dSYM",
        PRODUCT_BUNDLE_IDENTIFIER: "com.example.app",
        MARKETING_VERSION: "1.0.0",
        CURRENT_PROJECT_VERSION: "42",
        DERIVED_FILE_DIR: tmp,
      };

      // 1. Auto-detect sibling binary when TRACERA_ARTIFACTS_CLI is omitted
      execFileSync("sh", [scriptPath], { env: baseEnv, stdio: "pipe" });
      const autoLog = readFileSync(logFile, "utf8");
      expect(autoLog).toContain("BUNDLED:manifest --type apple_dsym");
      expect(autoLog).toContain("BUNDLED:upload --manifest");

      // 2. Explicit TRACERA_ARTIFACTS_CLI still overrides bundled sibling
      const overrideCli = join(tmp, "custom-cli");
      writeFileSync(
        overrideCli,
        `#!/bin/sh\nprintf 'OVERRIDE:%s\\n' "$*" >> "${logFile}"\n`,
        { mode: 0o755 },
      );
      execFileSync("sh", [scriptPath], {
        env: { ...baseEnv, TRACERA_ARTIFACTS_CLI: overrideCli },
        stdio: "pipe",
      });
      const fullLog = readFileSync(logFile, "utf8");
      expect(fullLog).toContain("OVERRIDE:manifest --type apple_dsym");
      expect(fullLog).toContain("OVERRIDE:upload --manifest");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
