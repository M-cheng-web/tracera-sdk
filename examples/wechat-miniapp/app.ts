import {
  createTraceraWeChatMiniApp,
  wrapRequest,
} from "@tracera/wechat-miniapp";

const PAGE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  "pages/index/index": "示例首页",
  "pages/detail/index": "Component 页面示例",
});

export const PROBE_SERVER_URL =
  typeof __TRACERA_PROBE_SERVER_URL__ === "string" &&
  __TRACERA_PROBE_SERVER_URL__.length > 0
    ? __TRACERA_PROBE_SERVER_URL__
    : "https://tracera.example.com/api";
export const PROBE_BUSINESS_URL =
  typeof __TRACERA_PROBE_BUSINESS_URL__ === "string" &&
  __TRACERA_PROBE_BUSINESS_URL__.length > 0
    ? __TRACERA_PROBE_BUSINESS_URL__
    : `${PROBE_SERVER_URL.replace(/\/+$/u, "")}/healthz`;
export const PROBE_CALLBACK_URL =
  typeof __TRACERA_PROBE_CALLBACK_URL__ === "string" &&
  __TRACERA_PROBE_CALLBACK_URL__.length > 0
    ? __TRACERA_PROBE_CALLBACK_URL__
    : "";
export const PROBE_ACCESS_KEY =
  typeof __TRACERA_PROBE_ACCESS_KEY__ === "string" &&
  __TRACERA_PROBE_ACCESS_KEY__.length > 0
    ? __TRACERA_PROBE_ACCESS_KEY__
    : "replace-with-application-access-key";
export const PROBE_MARKER =
  typeof __TRACERA_PROBE_MARKER__ === "string" &&
  __TRACERA_PROBE_MARKER__.length > 0
    ? __TRACERA_PROBE_MARKER__
    : "wechat-example";
export const PROBE_AUTO_RUN =
  typeof __TRACERA_PROBE_AUTO_RUN__ === "boolean"
    ? __TRACERA_PROBE_AUTO_RUN__
    : false;

export const tracera = createTraceraWeChatMiniApp({
  serverUrl: PROBE_SERVER_URL,
  accessKey: PROBE_ACCESS_KEY,
  environment: "development",
  appVersion: "1.0.0",
  hooks: {
    resolvePageIdentity: ({ route }) => {
      const normalized = route?.replace(/^\/+/u, "") ?? "";
      const name = PAGE_NAMES[normalized];
      return name ? { key: `/${normalized}`, name } : undefined;
    },
    checkRequest(context) {
      const requestId = context.getResponseHeader("x-request-id");
      const rawTraceparent = context.getResponseHeader("traceparent");
      const traceIdMatch = rawTraceparent?.match(
        /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i,
      );
      const traceId = traceIdMatch?.[1]?.toLowerCase();
      return {
        outcome:
          context.status !== null && context.status >= 200 && context.status < 400
            ? "success"
            : "failure",
        ...(requestId ? { requestId } : {}),
        ...(traceId ? { traceId } : {}),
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
