type WeChatExampleApi = import("@tracera/wechat-miniapp").WeChatMiniAppApi & {
  navigateTo?(options: { url: string }): void;
  navigateBack?(options?: { delta?: number }): void;
};

declare const wx: WeChatExampleApi;
declare function App(definition: Record<string, unknown>): unknown;
declare function Page(definition: Record<string, unknown>): unknown;
declare function Component(definition: Record<string, unknown>): unknown;
