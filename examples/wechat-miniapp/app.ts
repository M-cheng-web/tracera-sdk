import { createTraceraWeChatMiniApp } from "@tracera/wechat-miniapp";

export const tracera = createTraceraWeChatMiniApp({
  serverUrl: "https://tracera.example.com/api",
  accessKey: "replace-with-application-access-key",
});

App({
  onLaunch() {
    tracera.track("example_launch");
  },
});
