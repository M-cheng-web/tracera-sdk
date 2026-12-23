import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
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
function deliverySnippets(): string[] {
  const lines = readFileSync(join(root, DELIVERY_SCRIPT), "utf8")
    .split("\n")
    .map((line) => /^\s+("(?:[^"\\]|\\.)*"),$/u.exec(line)?.[1])
    .filter((literal) => literal !== undefined)
    .map((literal) => JSON.parse(literal) as string);
  return [...lines.join("\n").matchAll(/^```ts\n([\s\S]*?)^```$/gmu)].map((match) => match[1]!);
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
    for (const [index, snippet] of deliverySnippets().entries()) {
      const imports = traceraImports(snippet);
      if (imports) snippets.set(`${DELIVERY_SCRIPT}#${index}`, imports);
    }
    expect(snippets.size).toBeGreaterThan(10);
    expect(typeErrors(snippets)).toEqual([]);
  }, 60_000);

  it("offline Browser reference type-checks", () => {
    const snippet = deliverySnippets().find((text) => text.includes('from "@tracera/browser"'));
    expect(snippet).toBeDefined();
    expect(typeErrors(new Map([["browser", snippet!]]))).toEqual([]);
  }, 60_000);
});
