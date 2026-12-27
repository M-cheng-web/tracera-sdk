type WeChatExampleApi = import("@tracera/wechat-miniapp").WeChatMiniAppApi & {
  navigateTo?(options: { url: string; success?: () => void; fail?: () => void }): void;
  navigateBack?(options?: { delta?: number }): void;
};

declare const wx: WeChatExampleApi;
declare function App(definition: Record<string, unknown>): unknown;
declare function Page(definition: Record<string, unknown>): unknown;
declare function Component(definition: Record<string, unknown>): unknown;
declare function getApp<T = Record<string, unknown>>(): T;
declare const __TRACERA_PROBE_SERVER_URL__: string | undefined;
declare const __TRACERA_PROBE_BUSINESS_URL__: string | undefined;
declare const __TRACERA_PROBE_CALLBACK_URL__: string | undefined;
declare const __TRACERA_PROBE_ACCESS_KEY__: string | undefined;
declare const __TRACERA_PROBE_MARKER__: string | undefined;
declare const __TRACERA_PROBE_AUTO_RUN__: boolean | undefined;
