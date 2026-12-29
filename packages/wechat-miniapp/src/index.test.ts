import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTraceraWeChatMiniGame,
  createTraceraWeChatMiniApp,
  wrapRequest,
  WeChatMiniGameClient,
  type WeChatMiniAppApi,
  type WeChatMiniAppClient,
} from "./index";

type RequestOptions = Record<string, unknown> & {
  url?: string;
  data?: string;
  success?: (result: { statusCode?: number; data?: unknown; header?: Record<string, string> }) => unknown;
  fail?: (result: { errMsg?: string }) => unknown;
};

function harness(
  collectStatus = 202,
  collectionPolicy?: Record<string, unknown>,
) {
  const reports: Array<Record<string, unknown>> = [];
  const collectRequests: RequestOptions[] = [];
  const business: RequestOptions[] = [];
  const storage = new Map<string, unknown>();
  const errors = new Set<(message: string) => void>();
  const rejections = new Set<(event: { reason?: unknown }) => void>();
  const networkListeners = new Set<
    (event: { networkType?: unknown; isConnected?: unknown }) => void
  >();
  const showListeners = new Set<(options?: unknown) => void>();
  const hideListeners = new Set<() => void>();
  let performanceCallback: ((entries: unknown) => void) | undefined;
  const performanceDisconnect = vi.fn();
  const task = { abort: vi.fn() };
  const api: WeChatMiniAppApi = {
    request(options) {
      const request = options as RequestOptions;
      if (String(request.url).endsWith("/api/collect")) {
        collectRequests.push(request);
        reports.push(JSON.parse(String(request.data)) as Record<string, unknown>);
        queueMicrotask(() => request.success?.({
          statusCode: collectStatus,
          data: {
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              schemaVersion: 2,
              pluginControls: {},
              ...(collectionPolicy ? { collectionPolicy } : {}),
            },
            timestamp: Date.now(),
            requestId: "wechat-request",
          },
        }));
      } else {
        business.push(request);
      }
      return task;
    },
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    getDeviceInfo: () => ({
      platform: "ios",
      model: "test-phone",
      system: "test-os",
    }),
    getWindowInfo: () => ({
      screenWidth: 390,
      screenHeight: 844,
    }),
    onError: (listener) => errors.add(listener),
    offError: (listener) => errors.delete(listener),
    onUnhandledRejection: (listener) => rejections.add(listener),
    offUnhandledRejection: (listener) => rejections.delete(listener),
    getNetworkType: ({ success }) => success?.({ networkType: "wifi", isConnected: true }),
    onNetworkStatusChange: (listener) => networkListeners.add(listener),
    offNetworkStatusChange: (listener) => networkListeners.delete(listener),
    getPerformance: () => ({
      createObserver(callback) {
        performanceCallback = callback;
        return { observe: vi.fn(), disconnect: performanceDisconnect };
      },
    }),
    onShow: (listener) => showListeners.add(listener),
    offShow: (listener) => showListeners.delete(listener),
    onHide: (listener) => hideListeners.add(listener),
    offHide: (listener) => hideListeners.delete(listener),
  };
  let appDefinition: Record<string, unknown> | undefined;
  let pageDefinition: Record<string, unknown> | undefined;
  let componentDefinition: Record<string, unknown> | undefined;
  const globals = {
    App(definition: Record<string, unknown>) {
      appDefinition = definition;
      return definition;
    },
    Page(definition: Record<string, unknown>) {
      pageDefinition = definition;
      return definition;
    },
    Component(definition: Record<string, unknown>) {
      componentDefinition = definition;
      return definition;
    },
  };
  return {
    api,
    business,
    collectRequests,
    errors,
    globals,
    reports,
    rejections,
    networkListeners,
    showListeners,
    hideListeners,
    performanceDisconnect,
    reportPerformance: (entries: unknown) => performanceCallback?.(entries),
    task,
    appDefinition: () => appDefinition,
    pageDefinition: () => pageDefinition,
    componentDefinition: () => componentDefinition,
  };
}

let client: WeChatMiniAppClient | WeChatMiniGameClient | undefined;

afterEach(async () => {
  await client?.destroy();
  client = undefined;
  vi.restoreAllMocks();
});

describe("WeChat Mini Program integration", () => {
  it("patches the real host, freezes request context and restores exact hooks", async () => {
    const runtime = harness();
    const originalRequest = runtime.api.request;
    const originalApp = runtime.globals.App;
    const originalPage = runtime.globals.Page;
    const miniapp = createTraceraWeChatMiniApp({
      wx: runtime.api,
      globals: runtime.globals,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      requestExtensions: { deployment: "private-cloud" },
      batch: { flushIntervalMs: 60_000 },
      hooks: {
        resolvePageIdentity: ({ route }) => route ? { key: route, name: "Page " + route } : undefined,
        checkRequest(context) {
          return {
            outcome: "success",
            message: "business accepted",
            requestId: context.getResponseHeader("x-request-id"),
            traceId: "trace-business",
          };
        },
      },
    });
    client = miniapp;
    expect(runtime.api.request).not.toBe(originalRequest);
    expect(runtime.globals.App).not.toBe(originalApp);
    expect(runtime.globals.Page).not.toBe(originalPage);

    runtime.globals.App?.({});
    (runtime.appDefinition()?.onLaunch as (() => void) | undefined)?.();
    runtime.reportPerformance([
      { entryType: "navigation", name: "route", duration: 9 },
      { entryType: "navigation", name: "appLaunch", duration: 18 },
    ]);
    (runtime.appDefinition()?.onShow as (() => void) | undefined)?.();
    runtime.globals.Page?.({});
    const pageHost = { route: "/start" };
    (runtime.pageDefinition()?.onLoad as ((this: typeof pageHost) => void) | undefined)?.call(pageHost);
    (runtime.pageDefinition()?.onShow as ((this: typeof pageHost) => void) | undefined)?.call(pageHost);
    (runtime.pageDefinition()?.onReady as ((this: typeof pageHost) => void) | undefined)?.call(pageHost);
    miniapp.reportAppStartPerformance("warm", 12);

    expect(runtime.api.request({
      url: "https://business.test/orders?token=hidden",
      method: "POST",
      success: () => undefined,
    })).toBe(runtime.task);
    const firstView = miniapp.getContext().viewId;
    miniapp.reportPageView({ route: "/complete", name: "完成页" });
    expect(miniapp.getContext().pageIdentity).toEqual({
      key: "/complete",
      name: "完成页",
    });
    const queueBeforeResponse = client.getStatus().queueEvents;
    runtime.business[0]?.success?.({
      statusCode: 204,
      data: {},
      header: { "x-request-id": "business-request" },
    });
    await vi.waitFor(() =>
      expect(client?.getStatus().queueEvents).toBeGreaterThan(queueBeforeResponse),
    );
    for (const listener of runtime.errors) listener("host error");
    for (const listener of runtime.rejections) listener({ reason: "host rejection" });
    await client.flush();

    const reports = runtime.reports;
    const events = reports.flatMap((report) => report.events as Array<Record<string, unknown>>);
    const http = events.find((event) => event.name === "http");
    const appStartPerformance = events.find(
      (event) =>
        event.type === "performance" && event.name === "app_start",
    );
    expect(http).toMatchObject({
      route: "/start",
      viewId: firstView,
      pageIdentity: { key: "/start", name: "Page /start" },
      data: {
        url: "https://business.test/orders",
        durationMs: expect.any(Number),
        status: 204,
        outcome: "success",
        outcomeSource: "check_request",
        outcomeMessage: "business accepted",
        requestId: "business-request",
        traceId: "trace-business",
      },
    });
    expect(appStartPerformance).not.toHaveProperty("viewId");
    expect(appStartPerformance).not.toHaveProperty("route");
    expect(reports.some((report) =>
      (report.meta as Record<string, unknown>).networkType === "wifi",
    )).toBe(true);
    expect(reports.every((report) =>
      (report.extensions as Record<string, unknown>).deployment ===
      "private-cloud",
    )).toBe(true);
    expect(events.map((event) => event.name)).toEqual(expect.arrayContaining([
      "app_start",
      "app_foreground",
      "page_view",
      "screen_render",
      "page_end",
      "javascript",
      "unhandled_rejection",
    ]));

    await client.destroy();
    client = undefined;
    expect(runtime.api.request).toBe(originalRequest);
    expect(runtime.globals.App).toBe(originalApp);
    expect(runtime.globals.Page).toBe(originalPage);
    expect(runtime.errors.size).toBe(0);
    expect(runtime.rejections.size).toBe(0);
    expect(runtime.networkListeners.size).toBe(0);
    expect(runtime.performanceDisconnect).toHaveBeenCalledOnce();
  });

  it("updates network context from host facts and ignores late callbacks", async () => {
    const runtime = harness();
    client = createTraceraWeChatMiniApp({
      wx: runtime.api,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    runtime.networkListeners.forEach((listener) =>
      listener({ networkType: "4g", isConnected: true }),
    );
    client.track("connected");
    await client.flush();
    expect(runtime.reports.at(-1)?.meta).toMatchObject({ networkType: "4g" });
    const late = [...runtime.networkListeners][0];
    await client.destroy();
    client = undefined;
    late?.({ networkType: "none", isConnected: false });
    expect(runtime.networkListeners.size).toBe(0);
  });

  it("supports Mini Games without manufacturing a page", async () => {
    const runtime = harness();
    client = createTraceraWeChatMiniGame({
      wx: runtime.api,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    runtime.showListeners.forEach((listener) => listener());
    client.track("game_ready");
    await client.flush();
    await vi.waitFor(() => expect(runtime.reports.length).toBeGreaterThan(0));
    runtime.hideListeners.forEach((listener) => listener());
    await client.flush();
    const events = runtime.reports.flatMap(
      (report) => report.events as Array<Record<string, unknown>>,
    );
    expect(runtime.reports[0]?.meta).toMatchObject({
      sdkName: "@tracera/wechat-miniapp",
      runtimePlatform: "wechat_minigame",
      framework: "wechat-minigame",
    });
    expect("reportPageView" in client).toBe(false);
    expect("onPageHide" in client).toBe(false);
    expect("reportPageRender" in client).toBe(false);
    expect("captureHttp" in client).toBe(false);
    expect("captureContext" in client).toBe(false);
    expect(events.map((event) => event.name)).toEqual(
      expect.arrayContaining([
        "app_start",
        "app_foreground",
        "app_background",
        "game_ready",
      ]),
    );
    for (const event of events) {
      expect(event).not.toHaveProperty("viewId");
      expect(event).not.toHaveProperty("route");
    }
    await client.destroy();
    client = undefined;
    expect(runtime.showListeners.size).toBe(0);
    expect(runtime.hideListeners.size).toBe(0);
  });

  it("still registers error listeners when off* is absent and gates callbacks after destroy", async () => {
    const runtime = harness();
    const {
      offError,
      offUnhandledRejection,
      ...api
    }: WeChatMiniAppApi = runtime.api;
    void offError;
    void offUnhandledRejection;
    client = createTraceraWeChatMiniApp({
      wx: api,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });

    expect(runtime.errors.size).toBe(1);
    expect(runtime.rejections.size).toBe(1);
    for (const listener of runtime.errors) listener("active error");
    await client.flush();
    expect(runtime.reports.flatMap((r) => r.events as Array<Record<string, unknown>>).some((e) => e.name === "javascript")).toBe(true);

    const beforeDestroyCount = runtime.reports.length;
    await client.destroy();
    client = undefined;
    for (const listener of runtime.errors) listener("late error after destroy");
    expect(runtime.reports.length).toBe(beforeDestroyCount);
  });

  it("auto-populates appVersion from getAccountInfoSync and captures lazy-load and page-not-found errors", async () => {
    const runtime = harness();
    let lazyLoadListener: ((event?: Record<string, unknown>) => void) | undefined;
    let pageNotFoundListener: ((event?: Record<string, unknown>) => void) | undefined;
    const api: WeChatMiniAppApi = {
      ...runtime.api,
      getAccountInfoSync: () => ({ miniProgram: { version: "2.3.4", envVersion: "release" } }),
      onLazyLoadError: (l) => { lazyLoadListener = l; },
      offLazyLoadError: () => { lazyLoadListener = undefined; },
      onPageNotFound: (l) => { pageNotFoundListener = l; },
      offPageNotFound: () => { pageNotFoundListener = undefined; },
    };
    client = createTraceraWeChatMiniApp({
      wx: api,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    lazyLoadListener?.({ type: "subpackage", subpackage: "pkgA", errMsg: "subpackage load failed" });
    pageNotFoundListener?.({ path: "pages/missing/index", isEntryPage: false });
    await client.flush();

    expect(runtime.reports.at(-1)?.meta).toMatchObject({ appVersion: "2.3.4" });
    const events = runtime.reports.flatMap((r) => r.events as Array<Record<string, unknown>>);
    expect(events.some((e) => (e.data as Record<string, unknown>).errorName === "MiniProgramLazyLoadError")).toBe(true);
    expect(events.some((e) => (e.data as Record<string, unknown>).errorName === "MiniProgramPageNotFound")).toBe(true);
  });

  it("reads already-buffered navigation appLaunch entries from getEntriesByType on init", async () => {
    const runtime = harness();
    const observeSpy = vi.fn();
    const api: WeChatMiniAppApi = {
      ...runtime.api,
      getPerformance: () => ({
        getEntriesByType: (entryType: string) =>
          entryType === "navigation"
            ? [{ entryType: "navigation", name: "appLaunch", duration: 248 }]
            : [],
        createObserver: () => ({
          observe: observeSpy,
          disconnect: vi.fn(),
        }),
      }),
    };
    client = createTraceraWeChatMiniApp({
      wx: api,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    await client.flush();

    const events = runtime.reports.flatMap((r) => r.events as Array<Record<string, unknown>>);
    expect(
      events.some(
        (e) =>
          e.type === "performance" &&
          e.name === "app_start" &&
          (e.data as Record<string, unknown>).durationMs === 248,
      ),
    ).toBe(true);
    expect(observeSpy).not.toHaveBeenCalled();
  });

  it("continues restoring independent host owners when one cleanup throws", async () => {
    const runtime = harness();
    const originalRequest = runtime.api.request;
    const originalApp = runtime.globals.App;
    const originalPage = runtime.globals.Page;
    (runtime.api as { offError?: WeChatMiniAppApi["offError"] }).offError = () => {
      throw new Error("host cleanup failed");
    };
    client = createTraceraWeChatMiniApp({
      wx: runtime.api,
      globals: runtime.globals,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });

    await client.destroy();
    expect(runtime.api.request).toBe(originalRequest);
    expect(runtime.globals.App).toBe(originalApp);
    expect(runtime.globals.Page).toBe(originalPage);
    expect(runtime.rejections.size).toBe(0);
    expect(runtime.networkListeners.size).toBe(0);
    expect(client.getDiagnostics().entries.map((entry) => entry.code)).toContain(
      "INTEGRATION_CLEANUP_FAILED",
    );
    client = undefined;
  });

  it("applies one local collection policy before events enter the shared queue", async () => {
    const runtime = harness();
    client = createTraceraWeChatMiniApp({
      wx: runtime.api,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      collection: {
        networkEnabled: false,
        errorEnabled: false,
        behaviorCustomEnabled: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    expect(client.track("disabled_custom")).toMatchObject({
      status: "dropped",
      reason: "collection_policy",
    });
    expect(client.reportError(new Error("disabled"))).toMatchObject({
      status: "dropped",
      reason: "collection_policy",
    });
    runtime.api.request({
      url: "https://business.test/orders",
      method: "GET",
      success: () => undefined,
    });
    runtime.business[0]?.success?.({ statusCode: 200, data: {} });
    expect(client.onAppLaunch("cold").status).toBe("accepted");
    expect("captureHttp" in client).toBe(false);
    expect("shouldCaptureHttp" in client).toBe(false);
    expect("setRequestInstrumentation" in client).toBe(false);
    await client.flush();
    expect(runtime.reports[0]?.meta).toMatchObject({
      collectionPolicy: {
        appliedRevision: 0,
        detailSessionSelected: true,
      },
    });
    expect((runtime.reports[0]?.events as Array<Record<string, unknown>>).map((event) => event.name)).toEqual(["app_start"]);
  });

  it("never leaks the Tracera access key into custom authentication", async () => {
    const runtime = harness();
    client = createTraceraWeChatMiniApp({
      wx: runtime.api,
      globals: {},
      serverUrl: "https://collector.test/api",
      authentication: "custom",
      accessKey: "must-not-be-sent",
      hooks: {
        resolveRequestHeaders(context) {
          return {
            ...context.defaultHeaders,
            authorization: "Bearer custom-server-token",
          };
        },
      },
      batch: { flushIntervalMs: 60_000 },
    });
    client.track("custom_authentication");
    await client.flush();

    const headers = runtime.collectRequests[0]?.header as
      | Record<string, string>
      | undefined;
    expect(headers?.authorization).toBe("Bearer custom-server-token");
    expect(headers?.["x-tracera-access-key"]).toBeUndefined();
  });

  it("does not turn HTTP status into best-effort delivery state", async () => {
    const runtime = harness(500);
    client = createTraceraWeChatMiniApp({
      wx: runtime.api,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    client.track("one_attempt_only");
    await expect(client.flush()).resolves.toBeUndefined();
    expect(runtime.collectRequests).toHaveLength(1);
    expect(client.getStatus().queueEvents).toBe(0);
  });

  it("applies a valid remote policy without overriding explicit local locks", async () => {
    const remotePolicy: Record<string, unknown> = {
      schemaVersion: 2,
      revision: 7,
      expiresAt: Date.now() + 60_000,
      basePerformanceEnabled: true,
      networkEnabled: true,
      errorEnabled: true,
      behaviorCustomEnabled: false,
      detailSessionSampleRate: 1,
      ignoredPageUrlPrefixes: [],
      ignoredHttpUrlPrefixes: [],
    };
    const runtime = harness(202, remotePolicy);
    client = createTraceraWeChatMiniApp({
      wx: runtime.api,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    client.onAppLaunch("cold");
    await client.flush();
    expect(client.track("remote_disabled")).toMatchObject({
      status: "dropped",
      reason: "collection_policy",
    });
    remotePolicy.revision = "invalid";
    client.onAppShow();
    await client.flush();
    expect(runtime.reports.at(-1)?.meta).toMatchObject({
      collectionPolicy: {
        appliedRevision: 7,
      },
    });
    expect(client.track("still_remote_disabled").status).toBe("dropped");

    await client.destroy();
    client = undefined;
    const lockedRuntime = harness(202, {
      schemaVersion: 2,
      revision: 8,
      expiresAt: Date.now() + 60_000,
      basePerformanceEnabled: true,
      networkEnabled: true,
      errorEnabled: true,
      behaviorCustomEnabled: false,
      detailSessionSampleRate: 1,
      ignoredPageUrlPrefixes: [],
      ignoredHttpUrlPrefixes: [],
    });
    client = createTraceraWeChatMiniApp({
      wx: lockedRuntime.api,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      collection: { behaviorCustomEnabled: true },
      batch: { flushIntervalMs: 60_000 },
    });
    client.onAppLaunch("cold");
    await client.flush();
    expect(client.track("local_lock_wins").status).toBe("accepted");
  });

  it("never injects success/fail callbacks on Promise-style wx.request calls and captures HTTP telemetry", async () => {
    const runtime = harness();
    const receivedOptions: Array<Record<string, unknown>> = [];
    const abort = vi.fn();
    const baseRequest = runtime.api.request;
    const promiseApi: WeChatMiniAppApi = {
      ...runtime.api,
      request(options) {
        if (String(options.url).endsWith("/api/collect")) {
          return baseRequest(options);
        }
        receivedOptions.push({ ...options });
        if ("success" in options || "fail" in options) {
          throw new Error("Promise return suppressed by injected callbacks");
        }
        const promise =
          String(options.url).includes("fail")
            ? Promise.reject({ errMsg: "request:fail timeout" })
            : Promise.resolve({
                statusCode: 201,
                data: { ok: true },
                header: { "x-request-id": "req-promise\r\n" },
              });
        return Object.assign(promise, { abort });
      },
    };
    client = createTraceraWeChatMiniApp({
      wx: promiseApi,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });

    const reqPromise = promiseApi.request({
      url: "https://business.test/promise-orders",
      method: "POST",
    }) as Promise<{ statusCode: number }> & { abort?: () => void };
    expect(typeof reqPromise.then).toBe("function");
    expect(typeof reqPromise.abort).toBe("function");
    reqPromise.abort?.();
    expect(abort).toHaveBeenCalledOnce();
    const res = await reqPromise;
    expect(res.statusCode).toBe(201);
    expect("success" in receivedOptions[0]!).toBe(false);
    expect("fail" in receivedOptions[0]!).toBe(false);

    await expect(
      promiseApi.request({ url: "https://business.test/fail-orders" }),
    ).rejects.toEqual({ errMsg: "request:fail timeout" });

    await vi.waitFor(() => expect(client?.getStatus().queueEvents).toBe(2));
    await client.flush();
    const events = runtime.reports.flatMap(
      (report) => report.events as Array<{ name: string; data: Record<string, unknown> }>,
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "http",
        data: expect.objectContaining({
          url: "https://business.test/promise-orders",
          status: 201,
          requestId: "req-promise",
          outcome: "success",
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "http",
        data: expect.objectContaining({
          url: "https://business.test/fail-orders",
          transportState: "timeout",
          outcome: "failure",
        }),
      }),
    );
  });

  it("detects frozen/readonly wx.request, emits readonly_host state, and instruments via wrapRequest", async () => {
    const runtime = harness();
    const frozenWx = Object.freeze({ ...runtime.api });
    client = createTraceraWeChatMiniApp({
      wx: frozenWx,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    expect(client.getStatus().requestInstrumentation).toBe("readonly_host");
    expect(client.getDiagnostics().entries.map((entry) => entry.code)).toContain(
      "READONLY_HOST",
    );

    const wrapped = wrapRequest(client, (_opts: Record<string, unknown>) =>
      Promise.resolve({
        statusCode: 200,
        data: { wrapped: true },
        header: { "x-request-id": "wrapped-id" },
      }),
    );
    const result = await wrapped({
      url: "https://business.test/via-wrap",
      method: "GET",
    });
    expect(result).toMatchObject({ statusCode: 200 });
    await vi.waitFor(() => expect(client?.getStatus().queueEvents).toBe(1));
    await client.flush();
    const events = runtime.reports.flatMap(
      (report) => report.events as Array<{ name: string; data: Record<string, unknown> }>,
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "http",
        data: expect.objectContaining({
          url: "https://business.test/via-wrap",
          status: 200,
          requestId: "wrapped-id",
        }),
      }),
    );
  });

  it("captures MiniGame script errors with debugId/frames and memory warnings while degrading missing optional APIs safely", async () => {
    const runtime = harness();
    const memoryListeners = new Set<(res?: { level?: unknown }) => void>();
    const minigameApi: WeChatMiniAppApi = {
      request: runtime.api.request,
      ...(runtime.api.onError ? { onError: runtime.api.onError } : {}),
      ...(runtime.api.offError ? { offError: runtime.api.offError } : {}),
      onMemoryWarning: (listener) => memoryListeners.add(listener),
      offMemoryWarning: (listener) => memoryListeners.delete(listener),
      // Deliberately omit offShow to verify safe degradation instead of constructor throw
      onShow: (listener) => runtime.showListeners.add(listener),
    };
    const debugGlobal = globalThis as Record<string, unknown>;
    const previousDebugIds = debugGlobal.__TRACERA_DEBUG_IDS__;
    debugGlobal.__TRACERA_DEBUG_IDS__ = {
      "game/main.js": "11111111-2222-4333-8444-555555555555",
    };
    try {
      client = createTraceraWeChatMiniGame({
        wx: minigameApi,
        serverUrl: "https://collector.test/api",
        accessKey: "public-key",
        batch: { flushIntervalMs: 60_000 },
      });
      // Missing offShow must no longer skip registering onShow.
      expect(runtime.showListeners.size).toBe(1);
      expect(client.getDiagnostics().entries.map((entry) => entry.code)).not.toContain(
        "LIFECYCLE_INTEGRATION_CLEANUP_UNAVAILABLE",
      );
      for (const listener of runtime.errors) {
        listener(
          "TypeError: cannot read frame\n    at renderLoop (appservice:///game/main.js:42:11)",
        );
      }
      for (const listener of memoryListeners) {
        listener({ level: 10 });
      }
      await client.flush();
      const events = runtime.reports.flatMap(
        (report) =>
          report.events as Array<{
            type: string;
            name: string;
            data: Record<string, unknown>;
            attributes?: Record<string, unknown>;
          }>,
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "error",
          name: "javascript",
          data: expect.objectContaining({
            errorName: "TypeError",
            bundlePath: "game/main.js",
            debugId: "11111111-2222-4333-8444-555555555555",
            frames: [
              expect.objectContaining({
                bundlePath: "game/main.js",
                functionName: "renderLoop",
                line: 42,
                column: 11,
                debugId: "11111111-2222-4333-8444-555555555555",
              }),
            ],
          }),
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "error",
          name: "handled",
          data: expect.objectContaining({
            severity: "warning",
            errorName: "MemoryWarning",
          }),
          attributes: expect.objectContaining({
            source: "wx.onMemoryWarning",
            level: 10,
          }),
        }),
      );
      await client.destroy();
      client = undefined;
      expect(memoryListeners.size).toBe(0);
    } finally {
      if (previousDebugIds === undefined) {
        delete debugGlobal.__TRACERA_DEBUG_IDS__;
      } else {
        debugGlobal.__TRACERA_DEBUG_IDS__ = previousDebugIds;
      }
    }
  });

  it("auto-flushes Mini Game on wx.onHide, guards destroyed state, and never throws on invalid inputs", async () => {
    const runtime = harness();
    client = createTraceraWeChatMiniGame({
      wx: runtime.api,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    expect(() => client!.track(null as never)).not.toThrow();
    expect(client.track(null as never)).toMatchObject({ status: "rejected", reason: "invalid_input" });
    expect(() => client!.reportMetric("bad", Number.NaN)).not.toThrow();
    expect(client.reportMetric("bad", Number.NaN)).toMatchObject({ status: "rejected", reason: "invalid_input" });

    client.track("queued_before_hide");
    expect(runtime.reports).toHaveLength(0);
    runtime.hideListeners.forEach((listener) => listener());
    await vi.waitFor(() => expect(runtime.reports.length).toBeGreaterThan(0));
    const events = runtime.reports.flatMap((r) => r.events as Array<{ name: string }>);
    expect(events.map((e) => e.name)).toEqual(expect.arrayContaining(["queued_before_hide", "app_background"]));

    await client.destroy();
    expect(() => client!.setUser({ id: "late-user" })).not.toThrow();
    expect(() => client!.setTags({ k: "v" })).not.toThrow();
    expect(client.getContext().userId).toBeUndefined();
    client = undefined;
  });

  it("rejects oversized initial tags (> 32 KiB) and suppresses breadcrumbs while opted out", async () => {
    const runtime = harness();
    expect(() =>
      createTraceraWeChatMiniApp({
        wx: runtime.api,
        globals: {},
        serverUrl: "https://collector.test/api",
        accessKey: "public-key",
        tags: { huge: "x".repeat(33 * 1024) },
      }),
    ).toThrow();

    const miniapp = createTraceraWeChatMiniApp({
      wx: runtime.api,
      globals: {},
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
    });
    client = miniapp;
    expect(() => miniapp.reportPageView(null as never)).not.toThrow();
    expect(miniapp.reportPageView(null as never)).toMatchObject({ status: "rejected", reason: "invalid_input" });

    miniapp.optOut();
    miniapp.reportPageView({ route: "/secret-opted-out-page" });
    miniapp.optIn();
    miniapp.reportPageView({ route: "/public-after-optin" });
    miniapp.reportError(new Error("after optIn"));
    await miniapp.flush();
    const err = runtime.reports
      .flatMap((r) => r.events as Array<{ type: string; data: Record<string, unknown> }>)
      .find((e) => e.type === "error");
    const crumbs = (err?.data.breadcrumbs as Array<{ message: string }> | undefined) ?? [];
    expect(crumbs.map((c) => c.message)).toEqual(["/public-after-optin"]);
    expect(JSON.stringify(err)).not.toContain("/secret-opted-out-page");
  });
});

type SentEvent = {
  type: string;
  name: string;
  route?: string;
  data: Record<string, unknown>;
};

describe("WeChat host boundaries", () => {
  const options = { serverUrl: "https://collector.test/api", accessKey: "public-key" };
  const policy = (overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 2,
    revision: 3,
    expiresAt: Date.now() + 60 * 60_000,
    basePerformanceEnabled: true,
    networkEnabled: true,
    errorEnabled: true,
    behaviorCustomEnabled: true,
    detailSessionSampleRate: 1,
    ignoredPageUrlPrefixes: [],
    ignoredHttpUrlPrefixes: [],
    ...overrides,
  });
  const sent = (reports: Array<Record<string, unknown>>, name?: string) =>
    reports
      .flatMap((report) => report.events as SentEvent[])
      .filter((event) => name === undefined || event.name === name);
  const start = (h: ReturnType<typeof harness>, extra: Record<string, unknown> = {}) => {
    const created = createTraceraWeChatMiniApp({
      wx: h.api,
      globals: h.globals,
      ...options,
      ...extra,
    });
    client = created;
    return created;
  };

  it("names each real error behind the shared MiniProgramError line", async () => {
    const h = harness();
    const active = start(h);
    const emit = (value: unknown) => {
      for (const listener of h.errors) listener(value as string);
    };
    for (let index = 0; index < 5; index += 1) {
      emit(
        `MiniProgramError\nfoo${index} is not defined\nReferenceError: foo${index} is not defined\n    at onTap (https://usr/app-service.js:1:${index + 10})`,
      );
    }
    emit(
      "SystemError (appServiceSDKScriptError)\nbad state\nTypeError: bad state\n    at run (https://usr/app-service.js:2:3)",
    );
    emit("MiniProgramError\nrequest:fail timeout");
    emit({
      message:
        "MiniProgramError\ngame over\nRangeError: game over\n    at loop (https://usr/game.js:7:8)",
      stack: "",
    });
    await active.flush();
    const errors = sent(h.reports, "javascript").map((event) => event.data);
    expect(errors.map((data) => `${String(data.errorName)}: ${String(data.message)}`)).toEqual([
      ...Array.from({ length: 5 }, (_, i) => `ReferenceError: foo${i} is not defined`),
      "TypeError: bad state",
      "Error: request:fail timeout",
      "RangeError: game over",
    ]);
    expect(errors.at(-1)?.frames).toMatchObject([{ line: 7, column: 8 }]);
  });

  it("applies the cached sampling decision on the next cold start and stops at optOut", async () => {
    const h = harness(202, policy({ detailSessionSampleRate: 0 }));
    const first = start(h);
    first.track("warm-up");
    await first.flush();
    first.resetSession();
    await first.destroy();
    h.reports.length = 0;
    // A new process and a new Session: only the policy cache survives.
    const second = start(h, { session: { scope: "next-start" } });
    h.api.request({ url: "https://api.test/a", success: () => undefined });
    h.business.at(-1)!.success?.({ statusCode: 200, data: {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    second.track("done");
    await second.flush();
    expect(sent(h.reports, "done")).toHaveLength(1);
    expect(sent(h.reports, "http")).toHaveLength(0);
  });

  it("measures the request, not the business callback or hook", async () => {
    const h = harness();
    const active = start(h, {
      hooks: {
        checkRequest: async () => {
          await new Promise((resolve) => setTimeout(resolve, 80));
          return true;
        },
      },
    });
    h.api.request({
      url: "https://api.test/a",
      success: () => {
        const until = Date.now() + 120;
        while (Date.now() < until);
      },
    });
    h.business[0]!.success?.({ statusCode: 200, data: {} });
    await new Promise((resolve) => setTimeout(resolve, 120));
    await active.flush();
    expect(Number(sent(h.reports, "http")[0]?.data.durationMs)).toBeLessThan(80);
  });

  it("keeps inherited page handlers", () => {
    const h = harness();
    start(h);
    const base = { onTap: () => "tapped", onShow: () => "shown" };
    h.globals.Page(Object.assign(Object.create(base) as Record<string, unknown>, { data: {} }));
    const page = h.pageDefinition()!;
    expect((page.onTap as () => string)()).toBe("tapped");
    expect((page.onShow as () => string).call({ route: "pages/a" })).toBe("shown");
  });

  it("starts an expired Session on the page being entered", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const h = harness();
      const active = start(h);
      active.reportPageView({ route: "pages/old" });
      await active.flush();
      h.reports.length = 0;
      vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
      active.reportPageView({ route: "pages/new" });
      await active.flush();
      expect(sent(h.reports, "page_view").map((event) => event.route)).toEqual(["pages/new"]);
      expect(sent(h.reports, "page_end").map((event) => event.route)).toEqual(["pages/old"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers a background batch over a slow network", async () => {
    const h = harness();
    const request = h.api.request;
    const aborted = vi.fn();
    let delivered = 0;
    const api = {
      ...h.api,
      request(input: Record<string, unknown>) {
        const slow = { ...input } as RequestOptions;
        const timer = setTimeout(() => {
          delivered += 1;
          request.call(h.api, slow);
        }, 1_500);
        return {
          abort: () => {
            clearTimeout(timer);
            aborted();
          },
        };
      },
    } as WeChatMiniAppApi;
    vi.useFakeTimers();
    try {
      const active = createTraceraWeChatMiniApp({ wx: api, globals: h.globals, ...options });
      client = active;
      active.track("before-hide");
      const hidden = active.onAppHide();
      await vi.advanceTimersByTimeAsync(1_600);
      await hidden;
      expect(aborted).not.toHaveBeenCalled();
      expect(delivered).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores gateway errors silently and never sends after optOut", async () => {
    const h = harness(502);
    const active = start(h);
    active.track("one");
    await active.flush();
    expect(JSON.stringify(active.getDiagnostics())).not.toContain("COLLECTION_POLICY_INVALID");
    const before = h.reports.length;
    active.track("queued");
    active.addBreadcrumb(null as never);
    active.optOut();
    await active.flush();
    await active.destroy();
    expect(h.reports).toHaveLength(before);
  });

  it("tracks Component()-constructed pages without firing page events for ordinary UI sub-components", async () => {
    const h = harness();
    const originalComponent = h.globals.Component;
    const miniapp = createTraceraWeChatMiniApp({
      wx: h.api,
      globals: h.globals,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
      batch: { flushIntervalMs: 60_000 },
      hooks: {
        resolvePageIdentity: ({ route }) =>
          route ? { key: `/${route}`, name: `页面 ${route}` } : undefined,
      },
    });
    client = miniapp;
    expect(h.globals.Component).not.toBe(originalComponent);

    // 1) Component()-based page (runtime `this.route` is populated)
    let originalLoadCalled = false;
    h.globals.Component({
      methods: {
        onLoad() {
          originalLoadCalled = true;
        },
      },
    });
    const componentPageDef = h.componentDefinition();
    const pageMethods = componentPageDef?.methods as Record<
      string,
      ((this: Record<string, unknown>) => void) | undefined
    >;
    const pageInstance = {
      route: "pages/detail/index",
      is: "pages/detail/index",
    };
    pageMethods.onLoad?.call(pageInstance);
    pageMethods.onShow?.call(pageInstance);
    pageMethods.onReady?.call(pageInstance);
    expect(originalLoadCalled).toBe(true);
    expect(miniapp.getContext().route).toBe("pages/detail/index");
    expect(miniapp.getContext().pageIdentity).toEqual({
      key: "/pages/detail/index",
      name: "页面 pages/detail/index",
    });

    // 2) Ordinary UI sub-component (runtime `this.route` is absent) must NOT emit PV or close active page
    h.globals.Component({ methods: {} });
    const childMethods = h.componentDefinition()?.methods as Record<
      string,
      ((this: Record<string, unknown>) => void) | undefined
    >;
    const childInstance = { is: "components/badge/index" };
    childMethods.onLoad?.call(childInstance);
    childMethods.onShow?.call(childInstance);
    childMethods.onReady?.call(childInstance);
    childMethods.onHide?.call(childInstance);
    childMethods.onUnload?.call(childInstance);
    expect(miniapp.getContext().route).toBe("pages/detail/index");

    // 3) Unload the real Component() page
    pageMethods.onUnload?.call(pageInstance);
    await miniapp.flush();

    const events = h.reports.flatMap(
      (report) => report.events as Array<Record<string, unknown>>,
    );
    expect(
      events.filter((e) => e.name === "page_view").map((e) => e.route),
    ).toEqual(["pages/detail/index"]);
    expect(
      events.filter((e) => e.name === "screen_render").map((e) => e.route),
    ).toEqual(["pages/detail/index"]);
    expect(
      events.filter((e) => e.name === "page_end").map((e) => e.route),
    ).toEqual(["pages/detail/index"]);

    await miniapp.destroy();
    client = undefined;
    expect(h.globals.Component).toBe(originalComponent);
  });

  it("records COMPONENT_HOOK_READONLY without throwing when globals.Component is frozen", async () => {
    const h = harness();
    const frozenGlobals: Record<string, unknown> = {
      App: h.globals.App,
      Page: h.globals.Page,
    };
    Object.defineProperty(frozenGlobals, "Component", {
      value: () => undefined,
      writable: false,
      configurable: false,
    });
    const miniapp = createTraceraWeChatMiniApp({
      wx: h.api,
      globals: frozenGlobals as typeof h.globals,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
    });
    client = miniapp;
    expect(
      miniapp
        .getDiagnostics()
        .entries.some((entry) => entry.code === "COMPONENT_HOOK_READONLY"),
    ).toBe(true);
  });

  it("preserves WeChat Component behavior methods (chains tracked Behavior and never shadows opaque pre-registered behavior)", async () => {
    const h = harness();
    const registeredComponents: Array<Record<string, unknown>> = [];
    let behaviorSeq = 0;
    const rawBehavior = (def: Record<string, unknown>) => {
      behaviorSeq += 1;
      return `behavior_${behaviorSeq}_${String(def.tag ?? "")}`;
    };
    const globals: Record<string, unknown> = {
      App: h.globals.App,
      Page: h.globals.Page,
      Behavior: rawBehavior,
      Component: (def: Record<string, unknown>) => {
        registeredComponents.push(def);
        return def;
      },
    };
    // Register an opaque behavior BEFORE Tracera init
    const opaqueBehavior = rawBehavior({ tag: "preexisting" });

    const miniapp = createTraceraWeChatMiniApp({
      wx: h.api,
      globals: globals as typeof h.globals,
      serverUrl: "https://collector.test/api",
      accessKey: "public-key",
    });
    client = miniapp;

    // 1. Tracked Behavior registered AFTER init: behavior.methods.onLoad must still run AND telemetry is captured
    const called: string[] = [];
    const trackedBehavior = (globals.Behavior as (d: Record<string, unknown>) => unknown)({
      tag: "tracked",
      methods: {
        onLoad() {
          called.push("behavior:onLoad");
        },
        onShow() {
          called.push("behavior:onShow");
        },
      },
    });
    (globals.Component as (d: Record<string, unknown>) => unknown)({
      behaviors: [trackedBehavior, "wx://form-field"],
      methods: {},
    });
    const compWithTracked = registeredComponents[0];
    const trackedMethods = compWithTracked?.methods as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const pageHost = { route: "pages/behavior-page/index" };
    trackedMethods.onLoad?.call(pageHost);
    trackedMethods.onShow?.call(pageHost);
    expect(called).toEqual(["behavior:onLoad", "behavior:onShow"]);

    // 2. Opaque behavior registered BEFORE init: undeclared methods must NOT be shadowed on base.methods
    (globals.Component as (d: Record<string, unknown>) => unknown)({
      behaviors: [opaqueBehavior],
      methods: {
        onShow() {
          called.push("own:onShow");
        },
      },
    });
    const compWithOpaque = registeredComponents[1];
    const opaqueMethods = compWithOpaque?.methods as Record<string, unknown>;
    expect(opaqueMethods.onLoad).toBeUndefined();
    expect(typeof opaqueMethods.onShow).toBe("function");
    expect(
      miniapp
        .getDiagnostics()
        .entries.some((entry) => entry.code === "COMPONENT_OPAQUE_BEHAVIOR_SKIPPED"),
    ).toBe(true);

    // 3. Non-object Component definition passes through untouched without throwing
    expect(() =>
      (globals.Component as (d: unknown) => unknown)(null),
    ).not.toThrow();

    await miniapp.flush();
    const events = h.reports.flatMap(
      (report) => report.events as Array<Record<string, unknown>>,
    );
    expect(
      events.some(
        (e) =>
          e.type === "view" &&
          e.name === "page_view" &&
          e.route === "pages/behavior-page/index",
      ),
    ).toBe(true);
  });

  it("pauses subsequent flushes until Retry-After expires on HTTP 429 or 503", async () => {
    const collectCalls: number[] = [];
    let statusToReturn = 429;
    let retryAfterHeader = "60";
    const api: WeChatMiniAppApi = {
      request(options) {
        const req = options as RequestOptions;
        if (String(req.url).endsWith("/api/collect")) {
          collectCalls.push(Date.now());
          queueMicrotask(() =>
            req.success?.({
              statusCode: statusToReturn,
              header: { "Retry-After": retryAfterHeader },
              data: { success: false, code: "RATE_LIMITED" },
            }),
          );
        }
        return { abort: vi.fn() };
      },
    };
    const client = createTraceraWeChatMiniApp({
      wx: api,
      serverUrl: "https://tracera.example.com/api",
      accessKey: "pk_retry_after",
      batch: { flushIntervalMs: 60_000 },
    });
    try {
      client.track("first_event");
      await client.flush();
      expect(collectCalls).toHaveLength(1);

      // While paused by Retry-After: 60, a second flush must NOT hit network.
      client.track("second_event_while_paused");
      await client.flush();
      expect(collectCalls).toHaveLength(1);
    } finally {
      await client.destroy();
    }

    // Separate client verifying HTTP 503 with Retry-After: 0 does not block.
    statusToReturn = 503;
    retryAfterHeader = "0";
    const secondCalls: number[] = [];
    const api503: WeChatMiniAppApi = {
      request(options) {
        const req = options as RequestOptions;
        if (String(req.url).endsWith("/api/collect")) {
          secondCalls.push(Date.now());
          queueMicrotask(() =>
            req.success?.({
              statusCode: statusToReturn,
              header: { "retry-after": retryAfterHeader },
              data: { success: false, code: "SERVICE_UNAVAILABLE" },
            }),
          );
        }
        return { abort: vi.fn() };
      },
    };
    const client503 = createTraceraWeChatMiniGame({
      wx: api503,
      serverUrl: "https://tracera.example.com/api",
      accessKey: "pk_retry_503",
      batch: { flushIntervalMs: 60_000 },
    });
    try {
      client503.track("game_evt_1");
      await client503.flush();
      client503.track("game_evt_2");
      await client503.flush();
      expect(secondCalls).toHaveLength(2);
    } finally {
      await client503.destroy();
    }
  });
});
