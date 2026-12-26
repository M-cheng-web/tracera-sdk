import { request, tracera } from "../../app";

Page({
  onReady() {
    tracera.reportMetric("example_ready", 1, { unit: "count" });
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
      url: "https://tracera.example.com/api/healthz",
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
