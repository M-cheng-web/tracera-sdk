import {
  PROBE_AUTO_RUN,
  PROBE_BUSINESS_URL,
  PROBE_CALLBACK_URL,
  PROBE_MARKER,
  PROBE_SERVER_URL,
  request,
  tracera,
} from "../../app";

function triggerWeChatProbeMappedError(marker: string): Error {
  const err = new Error(`TRACERA_WECHAT_MINIAPP_MAPPED_ERROR_${marker}`);
  err.name = "WeChatProbeError";
  return err;
}

function sendProbeHealthRequest(marker: string): Promise<number> {
  return new Promise((resolve) => {
    request({
      url: PROBE_BUSINESS_URL,
      method: "GET",
      header: {
        "x-request-id": `wx-probe-req-${marker}`,
        traceparent: "00-7bd92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      },
      success: (res: unknown) => {
        const status =
          res && typeof res === "object" && "statusCode" in res
            ? Number((res as { statusCode?: unknown }).statusCode ?? 0)
            : 200;
        resolve(status);
      },
      fail: () => resolve(0),
    });
  });
}

async function executeLiveProbe(markerInput?: string) {
  const marker =
    typeof markerInput === "string" && markerInput.length > 0
      ? markerInput
      : PROBE_MARKER;
  tracera.setUser({ id: `wx-probe-user-${marker}` });
  tracera.setTags({ channel: "wechat_live_probe", marker });
  tracera.addBreadcrumb({
    category: "custom",
    message: `wechat_miniapp_probe_${marker}`,
  });
  tracera.track("wechat_miniapp_live_probe", { source: "index", marker });

  const httpStatus = await sendProbeHealthRequest(marker);
  if (PROBE_BUSINESS_URL.includes("/business/checkout")) {
    await new Promise<void>((resolve) => {
      request({
        url: PROBE_BUSINESS_URL.replace("/business/checkout", "/business/error"),
        method: "GET",
        header: {
          "x-request-id": `wx-probe-fail-${marker}`,
          traceparent: "00-7bd92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b8-01",
        },
        success: () => resolve(),
        fail: () => resolve(),
      });
    });
  }
  const err = triggerWeChatProbeMappedError(marker);
  tracera.reportError(err, {
    severity: "error",
    attributes: { scene: "wechat_live_probe", marker },
  });

  await new Promise<void>((resolve) => {
    if (typeof wx.navigateTo === "function") {
      wx.navigateTo({
        url: "/pages/detail/index",
        success: () => setTimeout(resolve, 450),
        fail: () => resolve(),
      });
    } else {
      resolve();
    }
  });

  await tracera.flush();
  await new Promise<void>((resolve) => setTimeout(resolve, 300));
  await tracera.flush();

  const status = tracera.getStatus();
  const result = {
    ok: true,
    marker,
    httpStatus,
    status,
  };
  try {
    const app = getApp<Record<string, unknown>>();
    if (app) app.__traceraProbeResult = result;
  } catch {
    // ignore if getApp is unavailable
  }
  if (PROBE_CALLBACK_URL) {
    await new Promise<void>((resolve) => {
      wx.request({
        url: PROBE_CALLBACK_URL,
        method: "POST",
        header: { "content-type": "application/json" },
        data: result,
        success: () => resolve(),
        fail: () => resolve(),
      });
    });
  }
  return result;
}

Page({
  onReady() {
    tracera.reportMetric("example_ready", 1, { unit: "count" });
    if (PROBE_AUTO_RUN) {
      void executeLiveProbe(PROBE_MARKER);
    }
  },
  runLiveProbe(markerInput?: string) {
    return executeLiveProbe(markerInput);
  },
  signIn() {
    tracera.setUser({ id: "demo-uid-1001" });
    tracera.setTags({ channel: "wechat_example" });
    tracera.addBreadcrumb({ category: "custom", message: "user_signed_in" });
  },
  signOut() {
    tracera.clearUser();
  },
  captureEvent() {
    tracera.track("example_tap", { source: "index" });
  },
  captureHandledError() {
    tracera.reportError(new Error("example_handled_error"), {
      severity: "error",
      attributes: { scene: "index" },
    });
  },
  sendRequest() {
    request({
      url: `${PROBE_SERVER_URL.replace(/\/+$/u, "")}/healthz`,
      method: "GET",
      success: () => undefined,
      fail: () => undefined,
    });
  },
  openComponentPage() {
    wx.navigateTo?.({ url: "/pages/detail/index" });
  },
  toggleOptOut() {
    if (tracera.isOptedOut()) tracera.optIn();
    else tracera.optOut();
  },
  resetSession() {
    tracera.resetSession();
  },
  flushQueue() {
    void tracera.flush();
  },
});
