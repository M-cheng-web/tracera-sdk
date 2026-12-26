import {
  createTraceraWeChatMiniApp,
  wrapRequest,
} from "@tracera/wechat-miniapp";

const PAGE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "pages/index/index": "示例首页",
  "pages/detail/index": "Component 页面示例",
});

export const tracera = createTraceraWeChatMiniApp({
  serverUrl: "https://tracera.example.com/api",
  accessKey: "replace-with-application-access-key",
  environment: "development",
  appVersion: "1.0.0",
  hooks: {
    resolvePageIdentity: ({ route }) => {
      const normalized = route?.replace(/^\/+/u, "") ?? "";
      const name = PAGE_NAMES[normalized];
      return name ? { key: `/${normalized}`, name } : undefined;
    },
    checkRequest(context) {
      return {
        outcome:
          context.status !== null && context.status >= 200 && context.status < 400
            ? "success"
            : "failure",
        requestId: context.getResponseHeader("x-request-id"),
        traceId: context.getResponseHeader("traceparent"),
      };
    },
  },
});

// 当宿主 wx.request 为只读/冻结属性时自动回退到 wrapRequest
export const request =
  tracera.getStatus().requestInstrumentation === "readonly_host"
    ? wrapRequest(tracera, wx.request.bind(wx))
    : wx.request.bind(wx);

App({
  onLaunch() {
    tracera.addBreadcrumb({
      category: "lifecycle",
      message: "app_launch",
    });
  },
});
