export const LOCAL_TRACERA_SERVER_URL = "http://127.0.0.1:7010/api";

export type ExampleCatalogEntry = Readonly<{
  id: string;
  title: string;
  runtime: string;
  projectType: "web" | "wechat_miniapp" | "wechat_minigame" | "ios" | "android";
  accessKey: string | null;
}>;

export const EXAMPLE_CATALOG: readonly ExampleCatalogEntry[] = Object.freeze([
  {
    id: "vanilla",
    title: "Vanilla Browser",
    runtime: "Browser",
    projectType: "web",
    accessKey: "pk_SdkExampleVanilla",
  },
  {
    id: "next",
    title: "Next.js",
    runtime: "Next client",
    projectType: "web",
    accessKey: "pk_SdkExampleNext",
  },
  {
    id: "angular",
    title: "Angular",
    runtime: "Angular browser",
    projectType: "web",
    accessKey: "pk_SdkExampleAngular",
  },
  {
    id: "svelte",
    title: "Svelte",
    runtime: "Svelte browser",
    projectType: "web",
    accessKey: "pk_SdkExampleSvelte",
  },
  {
    id: "electron-renderer",
    title: "Electron Renderer",
    runtime: "Electron renderer",
    projectType: "web",
    accessKey: "pk_SdkExampleElectron",
  },
  {
    id: "uniapp",
    title: "UniApp H5",
    runtime: "UniApp request",
    projectType: "web",
    accessKey: "pk_SdkExampleUniApp",
  },
  {
    id: "custom-plugin",
    title: "Custom Plugin",
    runtime: "Browser plugin",
    projectType: "web",
    accessKey: "pk_SdkExamplePlugin",
  },
  {
    id: "custom-server",
    title: "Custom Server",
    runtime: "Protocol-only",
    projectType: "web",
    accessKey: null,
  },
]);

export function exampleById(id: string): ExampleCatalogEntry {
  const entry = EXAMPLE_CATALOG.find((candidate) => candidate.id === id);
  if (!entry) throw new Error(`UNKNOWN_EXAMPLE:${id}`);
  return entry;
}
