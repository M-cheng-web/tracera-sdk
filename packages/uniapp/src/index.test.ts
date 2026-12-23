import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTraceraUniApp,
  getTraceraEventLabelZhCn,
  TRACERA_CLIENT_EVENT,
  wrapRequest,
  type ReportNotice,
  type UniAppClient,
  type UniLike,
  type UniRequestResult,
} from "./index";

type RequestOptions = Record<string, unknown> & {
  url?: string;
  data?: string;
  header?: Record<string, string>;
  success?: (result: UniRequestResult) => void;
  fail?: (result: UniRequestResult) => void;
};

function runtime(platform = "h5") {
  const reports: Array<Record<string, unknown>> = [];
  const reportRequests: RequestOptions[] = [];
  const business: RequestOptions[] = [];
  const storage = new Map<string, unknown>();
  let appShowListener: (() => void) | undefined;
  let appHideListener: (() => void) | undefined;
  const uni: UniLike = {
    request(options: Record<string, unknown>) {
      const request = options as RequestOptions;
      if (String(request.url).endsWith("/api/collect")) {
        reportRequests.push(request);
        const body = JSON.parse(String(request.data)) as Record<string, unknown>;
        reports.push(body);
        queueMicrotask(() => request.success?.({
          statusCode: 202,
          data: {
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              schemaVersion: 2,
              pluginControls: {},
            },
            timestamp: Date.now(),
            requestId: "request-uniapp",
          },
          header: { "x-request-id": "request-uniapp" },
        }));
      } else {
        business.push(request);
      }
      return { abort: vi.fn() };
    },
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    onAppShow: (listener) => {
      appShowListener = listener;
    },
    offAppShow: (listener) => {
      if (appShowListener === listener) appShowListener = undefined;
    },
    onAppHide: (listener) => {
      appHideListener = listener;
    },
    offAppHide: (listener) => {
      if (appHideListener === listener) appHideListener = undefined;
    },
    getSystemInfoSync: () => ({
      deviceType: "phone",
      model: "test-device",
      system: "test-os",
      uniPlatform: platform,
      screenWidth: 390,
      screenHeight: 844,
    }),
  };
  return {
    uni,
    reports,
    reportRequests,
    business,
    show: () => appShowListener?.(),
    hide: () => appHideListener?.(),
  };
}

let client: UniAppClient | null = null;

function events(reports: Array<Record<string, unknown>>, name: string) {
  return reports
    .flatMap((report) => report.events as Array<{ name: string }>)
    .filter((event) => event.name === name);
}

afterEach(async () => {
  await client?.destroy();
  client = null;
  vi.restoreAllMocks();
});

describe("UniApp runtime", () => {
  it("rejects invalid identity configuration before patching the host runtime", () => {
    const harness = runtime();
    const originalRequest = harness.uni.request;
    expect(() => createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      environment: " invalid",
    })).toThrow("environment is invalid");
    expect(harness.uni.request).toBe(originalRequest);
  });

  it.each([
    ["h5", "web"],
    ["mp-weixin", "wechat_miniapp"],
    ["app-ios", "ios"],
    ["app-android", "android"],
  ])("projects the %s runtime as %s", async (platform, expected) => {
    const harness = runtime(platform);
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    client.onAppLaunch("cold");
    await client.flush();
    expect(harness.reports[0]).toMatchObject({
      meta: { runtimePlatform: expected, framework: "uniapp" },
      events: [{ type: "lifecycle", name: "app_start" }],
    });
  });

  it("publishes the final Collect attempt through the shared public event", async () => {
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    const reports: ReportNotice[] = [];
    client.on(TRACERA_CLIENT_EVENT.REPORT, (notice) => reports.push(notice));
    client.track("checkout", { amount: 1 });
    await client.flush();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.request.events[0]).toMatchObject({
      type: "custom",
      name: "checkout",
    });
    expect(getTraceraEventLabelZhCn(reports[0]!.request.events[0]!)).toBe(
      "自定义事件",
    );
  });

  it("includes immutable request extensions in every ordinary Collect", async () => {
    const harness = runtime();
    const extensions = { deployment: "private-cloud" };
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      requestExtensions: extensions,
      batch: { flushIntervalMs: 60_000 },
    });
    extensions.deployment = "changed-after-initialize";
    client.track("checkout");
    await client.flush();
    expect(harness.reports[0]).toMatchObject({
      extensions: { deployment: "private-cloud" },
    });
  });

  it("maps explicit UniApp lifecycle callbacks to the shared event catalog", async () => {
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    client.onAppLaunch("cold");
    client.onAppShow();
    client.reportPageView({ route: "/pages/index/index" });
    client.onPageHide("navigation");
    await client.onAppHide();

    const events = harness.reports.flatMap(
      (report) => report.events as Array<{ type: string; name: string }>,
    );
    expect(events.map((event) => `${event.type}/${event.name}`)).toEqual([
      "lifecycle/app_start",
      "lifecycle/app_foreground",
      "view/page_view",
      "view/page_end",
      "lifecycle/app_background",
    ]);
  });

  it("uses uni.request, the V2 envelope and stable client identity", async () => {
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { maxEvents: 10, flushIntervalMs: 60_000 },
    });
    expect(client.track("checkout", { amount: 1 })).toMatchObject({ status: "accepted" });
    await expect(client.flush()).resolves.toBeUndefined();
    expect(harness.reports).toHaveLength(1);
    expect(harness.reports[0]).toMatchObject({
      schemaVersion: 2,
      meta: {
        runtimePlatform: "web",
        deviceType: "phone",
        framework: "uniapp",
      },
      events: [{ type: "custom", name: "checkout" }],
    });
  });

  it("preserves host callback throw behavior while collecting HTTP facts", async () => {
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    const marker = new Error("host callback");
    harness.uni.request({
      url: "https://business.test/orders?secret=value",
      method: "POST",
      success() {
        throw marker;
      },
    });
    const pending = harness.business[0];
    expect(() => pending?.success?.({ statusCode: 200, data: { ok: true } })).toThrow(marker);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await client.flush();
    const events = harness.reports.flatMap((report) => report.events as Array<Record<string, unknown>>);
    expect(events).toContainEqual(expect.objectContaining({
      type: "network",
      name: "http",
      data: expect.objectContaining({
        url: "https://business.test/orders",
        outcome: "success",
      }),
    }));
  });

  it("restores the runtime on destroy and allows reinitialization", async () => {
    const harness = runtime();
    const original = harness.uni.request;
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    expect(harness.uni.request).not.toBe(original);
    expect(() => createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "second-key",
    })).toThrow();
    await client.destroy();
    expect(harness.uni.request).toBe(original);
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "second-key",
      batch: { flushIntervalMs: 60_000 },
    });
    expect(client.track("reinitialized").status).toBe("accepted");
  });

  it("releases runtime ownership even when a lifecycle cleanup throws", async () => {
    const harness = runtime();
    const original = harness.uni.request;
    (harness.uni as { offAppHide?: UniLike["offAppHide"] }).offAppHide = () => {
      throw new Error("host cleanup failed");
    };
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });

    await client.destroy();
    expect(harness.uni.request).toBe(original);
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "second-key",
      integrations: { lifecycle: false },
      batch: { flushIntervalMs: 60_000 },
    });
    expect(client.track("cleanup_recovered").status).toBe("accepted");
  });

  it("freezes identity at capture time and splits changed context into a new batch", async () => {
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      user: { id: "old-user", name: "旧用户" },
      batch: { maxEvents: 10, flushIntervalMs: 60_000 },
    });
    client.track("before_identity_change");
    client.setUser({ id: "new-user", name: "新用户" });
    client.track("after_identity_change");
    await client.flush();
    expect(harness.reports).toHaveLength(2);
    expect(harness.reports[0]).toMatchObject({
      meta: { userId: "old-user", userName: "旧用户" },
      events: [{ name: "before_identity_change" }],
    });
    expect(harness.reports[1]).toMatchObject({
      meta: { userId: "new-user", userName: "新用户" },
      events: [{ name: "after_identity_change" }],
    });
  });

  it("keeps an asynchronous HTTP fact on its request-start context with completion time and monotonic duration", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const mono = vi.spyOn(performance, "now").mockReturnValue(100);
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      user: { id: "request-user" },
      batch: { maxEvents: 10, flushIntervalMs: 60_000 },
    });
    client.reportPageView({ route: "/request-start" });
    const requestViewId = client.getContext().viewId;
    harness.uni.request({
      url: "https://business.test/slow",
      success: () => undefined,
    });

    now.mockReturnValue(2_000);
    mono.mockReturnValue(350);
    client.setUser({ id: "completion-user", name: "完成用户" });
    client.reportPageView({ route: "/request-complete" });
    harness.business[0]?.success?.({ statusCode: 200, data: {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await client.flush();

    const requestReport = harness.reports.find((report) =>
      (report.events as Array<{ name: string }>).some(
        (event) => event.name === "http",
      ),
    );
    const http = (
      requestReport?.events as Array<Record<string, unknown>>
    ).find((event) => event.name === "http");
    expect(requestReport?.meta).toMatchObject({ userId: "request-user" });
    expect(http).toMatchObject({
      timestamp: 2_000,
      route: "/request-start",
      viewId: requestViewId,
      data: { durationMs: 250 },
    });
  });

  it("shares the bounded local observation contract with Browser", async () => {
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    const capture = vi.fn();
    const removed = vi.fn();
    const view = vi.fn();
    const session = vi.fn();
    client.on("capture", capture);
    const disposeRemoved = client.on("capture", removed);
    client.on("view-change", view);
    client.on("session-change", session);
    disposeRemoved();

    const initial = client.getContext();
    client.track("checkout");
    client.reportPageView({ route: "/orders" });
    client.resetSession();

    await vi.waitFor(() => {
      expect(capture).toHaveBeenCalled();
      expect(view).toHaveBeenCalledTimes(2);
      expect(session).toHaveBeenCalledOnce();
    });
    expect(removed).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "accepted",
        type: "custom",
        name: "checkout",
      }),
    );
    expect(client.getContext().clientId).toBe(initial.clientId);
    expect(client.getContext().sessionId).not.toBe(initial.sessionId);
  });

  it("automatically rotates an idle Session on the registered app lifecycle", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      session: { idleTimeoutMs: 60_000 },
      batch: { flushIntervalMs: 60_000 },
    });
    const changed = vi.fn();
    client.on("session-change", changed);
    client.reportPageView({ route: "/orders" });
    const initialSessionId = client.getContext().sessionId;

    now.mockReturnValue(61_000);
    harness.show();

    expect(client.getContext().sessionId).not.toBe(initialSessionId);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
  });

  it("counts only foreground-visible time in page_end", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    client.reportPageView({ route: "/orders" });
    now.mockReturnValue(2_000);
    await client.onAppHide();
    now.mockReturnValue(10_000);
    client.onAppShow();
    now.mockReturnValue(12_000);
    client.reportPageView({ route: "/checkout" });
    await client.flush();
    const events = harness.reports.flatMap((report) =>
      (report.events ?? []) as Array<{
        name: string;
        data: Record<string, unknown>;
      }>,
    );
    expect(events.find((event) => event.name === "page_end")).toMatchObject({
      data: { durationMs: 3_000, reason: "navigation" },
    });
  });

  it("shares Browser custom-authentication and final-header semantics", async () => {
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "must-be-removed",
      batch: { flushIntervalMs: 60_000 },
      hooks: {
        resolveRequestHeaders({ defaultHeaders }) {
          const headers = { ...defaultHeaders };
          delete headers["x-tracera-access-key"];
          headers.authorization = "Bearer uni-token";
          return headers;
        },
      },
    });
    client.track("custom_authentication");
    await client.flush();
    expect(harness.reportRequests[0]?.header).toMatchObject({
      authorization: "Bearer uni-token",
    });
    expect(harness.reportRequests[0]?.header).not.toHaveProperty(
      "x-tracera-access-key",
    );
  });

  it("allows a custom server with no Access Key and records hook failures locally", async () => {
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      authentication: "custom",
      batch: { flushIntervalMs: 60_000 },
      hooks: {
        resolveRequestHeaders() {
          throw new Error("token unavailable");
        },
      },
    });
    client.track("header_hook_failure");
    await client.flush();
    expect(harness.reportRequests).toHaveLength(0);
    expect(client.getDiagnostics().entries).toContainEqual(
      expect.objectContaining({
        code: "REQUEST_HEADERS_HOOK_FAILED",
        count: 1,
      }),
    );
  });

  it("matches Browser diagnostics when checkRequest concurrency is exhausted", async () => {
    const harness = runtime();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const checkRequest = vi.fn(async () => {
      await gate;
      return { outcome: "success" as const };
    });
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
      hooks: { checkRequest },
    });
    for (let index = 0; index < 21; index += 1) {
      harness.uni.request({
        url: `https://business.test/request-${index}`,
        success: () => undefined,
      });
    }
    for (const request of harness.business) {
      request.success?.({ statusCode: 200, data: {}, header: {} });
    }
    await vi.waitFor(() => expect(checkRequest).toHaveBeenCalledTimes(20));
    expect(client.getDiagnostics().entries).toContainEqual(
      expect.objectContaining({
        code: "CHECK_REQUEST_CONCURRENCY_LIMIT",
        count: 1,
      }),
    );
    release();
    await vi.waitFor(() => expect(client?.getStatus().queueEvents).toBe(21));
    await client.flush();
    const events = harness.reports.flatMap(
      (report) => report.events as Array<{ data: Record<string, unknown> }>,
    );
    expect(
      events.filter(
        (event) =>
          event.data.outcomeSource === "sdk_default_after_hook_failure",
      ),
    ).toHaveLength(1);
  });

  it("correctly detects H5 web runtime even on iOS/Android mobile browsers and strips control characters", async () => {
    const harness = runtime("web");
    const mobileH5Uni: UniLike = {
      ...harness.uni,
      getSystemInfoSync: () => ({
        uniPlatform: "web",
        platform: "ios",
        osName: "ios",
        deviceType: "phone\r\n",
        model: "iPhone 15\u0000",
        system: "iOS 18.0\t",
      }),
    };
    client = createTraceraUniApp({
      uni: mobileH5Uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    client.onAppLaunch("cold");
    await client.flush();
    expect(harness.reports[0]?.meta).toMatchObject({
      runtimePlatform: "web",
      framework: "uniapp",
      deviceType: "phone",
      deviceModel: "iPhone 15",
      os: "iOS 18.0",
    });
  });

  it("resolves relative URLs against app location instead of collector serverUrl and preserves Promise returns", async () => {
    const harness = runtime("h5");
    const receivedOptions: Array<Record<string, unknown>> = [];
    const baseRequest = harness.uni.request;
    const promiseUni: UniLike = {
      ...harness.uni,
      request(options) {
        if (String(options.url).endsWith("/api/collect")) {
          return baseRequest(options);
        }
        receivedOptions.push({ ...options });
        if ("success" in options || "fail" in options) {
          throw new Error("Injected callback suppressed Promise return");
        }
        return Promise.resolve({
          statusCode: 200,
          data: { ok: true },
          header: { "x-request-id": "h5-rel\u0007" },
        });
      },
    };
    const originalLocation = globalThis.location;
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      writable: true,
      value: { href: "https://shop.customer.test/pages/cart/index.html" },
    });
    try {
      client = createTraceraUniApp({
        uni: promiseUni,
        serverUrl: "https://collector.test/api",
        accessKey: "public-key",
        batch: { flushIntervalMs: 60_000 },
      });
      const res = await promiseUni.request({
        url: "../api/orders?token=secret",
        method: "POST",
      });
      expect(res).toMatchObject({ statusCode: 200 });
      expect("success" in receivedOptions[0]!).toBe(false);
      expect("fail" in receivedOptions[0]!).toBe(false);
      await vi.waitFor(() => expect(client?.getStatus().queueEvents).toBe(1));
      await client.flush();
      const events = harness.reports.flatMap(
        (report) => report.events as Array<{ name: string; data: Record<string, unknown> }>,
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          name: "http",
          data: expect.objectContaining({
            url: "https://shop.customer.test/pages/api/orders",
            requestId: "h5-rel",
            outcome: "success",
          }),
        }),
      );
    } finally {
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        writable: true,
        value: originalLocation,
      });
    }
  });

  it("handles frozen/readonly uni.request cleanly with readonly_host status and wrapRequest", async () => {
    const harness = runtime("mp-weixin");
    const frozenUni = Object.freeze({ ...harness.uni });
    client = createTraceraUniApp({
      uni: frozenUni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    expect(client.getStatus().requestInstrumentation).toBe("readonly_host");
    expect(client.getDiagnostics().entries.map((e) => e.code)).toContain(
      "READONLY_HOST",
    );
    const wrapped = wrapRequest(client, (opts: Record<string, unknown>) =>
      Promise.resolve({ statusCode: 202, data: { url: opts.url } }),
    );
    await expect(
      wrapped({ url: "https://business.test/wrapped-uni" }),
    ).resolves.toMatchObject({ statusCode: 202 });
    await vi.waitFor(() => expect(client?.getStatus().queueEvents).toBe(1));
  });

  it("never throws on malformed runtime inputs and ignores mutations after destroy", async () => {
    const harness = runtime("mp-weixin");
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    expect(() => client!.reportPageView(null as never)).not.toThrow();
    expect(client.reportPageView(null as never)).toMatchObject({ status: "rejected", reason: "invalid_input" });
    expect(() => client!.track(123 as never)).not.toThrow();
    expect(client.track(123 as never)).toMatchObject({ status: "rejected", reason: "invalid_input" });
    await client.destroy();
    expect(() => client!.setUser({ id: "after-destroy" })).not.toThrow();
    expect(client.getContext().userId).toBeUndefined();
    client = null;
  });

  it("goes inert instead of throwing when the host cannot be observed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const options = { serverUrl: "https://collector.test/api", accessKey: "public-key" };
    client = createTraceraUniApp({ ...options, uni: {} as UniLike });
    expect(client.track("ignored")).toEqual({ status: "dropped", reason: "collection_policy" });
    await client.flush();
    client.onAppShow();
    expect(client.getStatus().requestInstrumentation).toBe("disabled");
    expect(JSON.stringify(client.getDiagnostics())).toContain("UNI_RUNTIME_UNAVAILABLE");
    expect(warn).toHaveBeenCalledTimes(1);
    await client.destroy();
    expect(client.track("late")).toEqual({ status: "rejected", reason: "client_destroyed" });
  });

  it.each(["mp-alipay", "mp-toutiao", "mp-baidu", "quickapp-webview"])(
    "never guesses a phone platform for the unsupported target %s",
    async (platform) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const harness = runtime(platform);
      const base = harness.uni.getSystemInfoSync!();
      const request = harness.uni.request;
      const uni: UniLike = {
        ...harness.uni,
        getSystemInfoSync: () => ({ ...base, platform: "ios", osName: "ios" }),
      };
      client = createTraceraUniApp({
        uni,
        serverUrl: "https://collector.test/api",
        accessKey: "public-key",
      });
      client.track("ignored");
      await client.flush();
      expect(harness.reports).toHaveLength(0);
      expect(uni.request).toBe(request);
      expect(JSON.stringify(client.getDiagnostics())).toContain("UNI_PLATFORM_UNSUPPORTED");
    },
  );

  it("does not claim to patch a stand-in for the host uni object", async () => {
    const harness = runtime();
    vi.stubGlobal("uni", { request: vi.fn() });
    try {
      client = createTraceraUniApp({
        uni: harness.uni,
        serverUrl: "https://collector.test/api",
        accessKey: "public-key",
      });
      expect(client.getStatus().requestInstrumentation).toBe("readonly_host");
      const request = wrapRequest(client, harness.uni.request);
      request({ url: "https://api.test/a", success: () => undefined });
      harness.business[0]!.success?.({ statusCode: 200, data: {} });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await client.flush();
      expect(events(harness.reports, "http")).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports each app visibility change once when the host also calls manually", async () => {
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
    });
    harness.show();
    client.onAppShow();
    harness.hide();
    await client.onAppHide();
    harness.show();
    await client.flush();
    expect(events(harness.reports, "app_foreground")).toHaveLength(2);
    expect(events(harness.reports, "app_background")).toHaveLength(1);
  });

  it("sends nothing that was queued before optOut", async () => {
    const harness = runtime();
    client = createTraceraUniApp({
      uni: harness.uni,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 250 },
    });
    client.track("before-opt-out");
    client.optOut();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await client.flush();
    await client.destroy();
    expect(harness.reports).toHaveLength(0);
  });
});
