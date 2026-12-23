// @vitest-environment jsdom

import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureReactError,
  createTracera,
  createVueErrorHandler,
  getTraceraEventLabelZhCn,
  TRACERA_CLIENT_EVENT,
  TraceraConfigError,
  type ReportNotice,
  type PluginContext,
  type TraceraClient,
} from "./index";

function parseCollectBody<T = Record<string, unknown>>(init?: RequestInit): T {
  const body = init?.body;
  if (body instanceof Uint8Array) {
    return JSON.parse(gunzipSync(body).toString("utf8")) as T;
  }
  return JSON.parse(String(body ?? "{}")) as T;
}

let client: TraceraClient | null = null;

function responseFor(body: BodyInit | null, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

function collectionPolicy(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2,
    revision: 1,
    expiresAt: Date.now() + 60 * 60_000,
    basePerformanceEnabled: true,
    networkEnabled: true,
    errorEnabled: true,
    behaviorCustomEnabled: true,
    detailSessionSampleRate: 1,
    ignoredPageUrlPrefixes: [],
    ignoredHttpUrlPrefixes: [],
    ...overrides,
  };
}

function installRuntime(fetchImplementation?: typeof fetch) {
  const sentBodies: unknown[] = [];
  const transport =
    fetchImplementation ??
    (vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/collect")) {
        const request = parseCollectBody<Record<string, unknown>>(init);
        sentBodies.push(request);
        return responseFor(
          JSON.stringify({
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              schemaVersion: 2,
              collectionPolicy: collectionPolicy(),
              pluginControls: {},
            },
            timestamp: Date.now(),
            requestId: "request-1",
          }),
          202,
        );
      }
      return responseFor("{}", 200);
    }) as typeof fetch);
  Object.defineProperty(window, "fetch", {
    configurable: true,
    writable: true,
    value: transport,
  });
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: transport,
  });
  Object.defineProperty(performance, "getEntriesByType", {
    configurable: true,
    value: () => [],
  });
  return { transport, sentBodies };
}

function create(
  overrides: Parameters<typeof createTracera>[0] = {
    serverUrl: "https://collector.test/api",
    accessKey: "public-access-key",
    integrations: { performance: false, blankScreen: false },
  },
) {
  client = createTracera(overrides);
  return client;
}

beforeEach(() => {
  document.body.innerHTML = "";
  history.replaceState({}, "", "/start");
  localStorage.clear();
});

afterEach(async () => {
  await client?.destroy();
  client = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("browser client host semantics", () => {
  it("freezes the declared identity for each view and isolates a broken resolver", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api", accessKey: "public-access-key",
      integrations: { pageView: false, performance: false },
      hooks: { resolvePageIdentity({ route }) {
        if (route === "/unmapped") throw new Error("missing route");
        return { key: "/orders/:id", name: "订单详情" };
      } },
    });
    for (const route of ["/orders/123", "/orders/456", "/unmapped"]) {
      history.replaceState({}, "", route);
      active.reportPageView({ route });
      active.track("visited", {});
    }
    await active.flush();
    const events = sentBodies.flatMap((body) => (body as { events: Array<{name: string; route?: string; pageIdentity?: object; viewId?: string}> }).events);
    const visits = events.filter(event => event.name === "page_view");
    expect(visits.map(event => event.pageIdentity)).toEqual([
      { key: "/orders/:id", name: "订单详情" }, { key: "/orders/:id", name: "订单详情" }, undefined,
    ]);
    expect(new Set(visits.map(event => event.viewId)).size).toBe(3);
    expect(events.filter(event => event.name === "page_end").map(event => event.route)).toEqual(["/orders/123", "/orders/456"]);
    expect(events.filter(event => event.name === "visited").map(event => event.pageIdentity)).toEqual(visits.map(event => event.pageIdentity));
  });

  it("freezes the first standard UTM attribution for each browser Session", async () => {
    sessionStorage.clear();
    history.replaceState(
      {},
      "",
      "/start?utm_source=wechat&utm_source=ignored&utm_medium=social&utm_campaign=launch",
    );
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
    });

    active.track("first-touch");
    await active.flush();
    history.replaceState({}, "", "/next?utm_source=community");
    active.track("same-session");
    await active.flush();
    await active.destroy();
    client = null;

    const restored = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
    });
    restored.track("restored-session");
    await restored.flush();
    restored.resetSession();
    restored.track("new-session");
    await restored.flush();

    const requests = sentBodies as Array<{
      meta: { attribution?: Record<string, string> };
    }>;
    expect(requests[0]?.meta.attribution).toEqual({
      source: "wechat",
      medium: "social",
      campaign: "launch",
    });
    expect(requests[1]?.meta.attribution).toEqual(
      requests[0]?.meta.attribution,
    );
    expect(requests[2]?.meta.attribution).toEqual(
      requests[0]?.meta.attribution,
    );
    expect(requests.at(-1)?.meta.attribution).toEqual({
      source: "community",
    });
  });

  it("does not scan later duplicate or non-standard query parameters", async () => {
    sessionStorage.clear();
    history.replaceState(
      {},
      "",
      "/start?utm_source=in%0Avalid&utm_source=community&token=secret&utm_extra=ignored",
    );
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
    });
    active.track("duplicate-source");
    await active.flush();

    const request = sentBodies[0] as { meta: { attribution?: unknown } };
    expect(request.meta.attribution).toBeUndefined();
    const serialized = JSON.stringify(request);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("utm_extra");
  });

  it("keeps first-touch attribution in process when sessionStorage is unavailable", async () => {
    history.replaceState({}, "", "/start?utm_source=wechat&utm_campaign=launch");
    const descriptor = Object.getOwnPropertyDescriptor(window, "sessionStorage");
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("storage unavailable");
      },
    });
    const { sentBodies } = installRuntime();
    try {
      const active = create({
        serverUrl: "https://collector.test/api",
        accessKey: "public-access-key",
        integrations: {
          pageView: false,
          http: false,
          errors: false,
          performance: false,
          click: false,
          exposure: false,
          blankScreen: false,
        },
      });
      active.track("first");
      await active.flush();
      history.replaceState({}, "", "/next?utm_source=community");
      active.track("second");
      await active.flush();
      const requests = sentBodies as Array<{
        meta: { attribution?: Record<string, string> };
      }>;
      expect(requests[0]?.meta.attribution).toEqual({
        source: "wechat",
        campaign: "launch",
      });
      expect(requests[1]?.meta.attribution).toEqual(
        requests[0]?.meta.attribution,
      );
    } finally {
      if (descriptor) Object.defineProperty(window, "sessionStorage", descriptor);
    }
  });

  it("exposes the final ordinary Collect attempt without delivery semantics", async () => {
    installRuntime();
    const active = create();
    const reports: ReportNotice[] = [];
    active.on(TRACERA_CLIENT_EVENT.REPORT, (notice) => reports.push(notice));
    active.on(TRACERA_CLIENT_EVENT.REPORT, () => {
      throw new Error("observer failure");
    });
    expect(active.track("checkout", { amount: 1 })).toEqual(
      expect.objectContaining({ status: "accepted" }),
    );
    await active.flush();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.request.events).toContainEqual(
      expect.objectContaining({ type: "custom", name: "checkout" }),
    );
    expect(reports[0]?.request).not.toHaveProperty("extensions");
    expect(getTraceraEventLabelZhCn({ type: "custom", name: "checkout" })).toBe(
      "自定义事件",
    );
  });

  it("preserves the host fetch response while observing on an isolated chain", async () => {
    let resolveExternal!: (value: Response) => void;
    const externalPromise = new Promise<Response>((resolve) => {
      resolveExternal = resolve;
    });
    const base = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input).includes("business.test")) return externalPromise;
      return Promise.resolve(
        responseFor(
          JSON.stringify({
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              schemaVersion: 2,
              collectionPolicy: collectionPolicy(),
              pluginControls: {},
            },
            timestamp: Date.now(),
            requestId: "request-1",
          }),
          202,
        ),
      );
    }) as typeof fetch;
    installRuntime(base);
    create();
    const returned = window.fetch("https://business.test/data");
    expect(returned).not.toBe(externalPromise);
    resolveExternal(responseFor("{}"));
    await expect(returned).resolves.toBe(await externalPromise);
    await Promise.resolve();
    expect(client?.getStatus().queueEvents).toBeGreaterThan(0);
  });

  it("keeps an asynchronous HTTP fact on the view where the request started", async () => {
    let resolveExternal!: (value: Response) => void;
    const externalPromise = new Promise<Response>((resolve) => {
      resolveExternal = resolve;
    });
    const sentBodies: Array<{
      events: Array<{
        type: string;
        name: string;
        viewId: string;
        pageUrl?: string;
      }>;
    }> = [];
    const base = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("business.test")) return externalPromise;
      if (String(input).endsWith("/api/collect")) {
        sentBodies.push(parseCollectBody(init));
        return responseFor(
          JSON.stringify({
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              schemaVersion: 2,
              collectionPolicy: collectionPolicy(),
              pluginControls: {},
            },
            timestamp: Date.now(),
            requestId: "request-view-context",
          }),
          202,
        );
      }
      return responseFor("{}", 200);
    }) as typeof fetch;
    installRuntime(base);
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: true,
        http: true,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
    });
    const request = window.fetch("https://business.test/orders");
    history.pushState({}, "", "/next-view");
    resolveExternal(responseFor("{}", 200));
    await request;
    await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(4));
    await active.flush();
    const events = sentBodies.flatMap((body) => body.events);
    const views = events.filter(
      (event) => event.type === "view" && event.name === "page_view",
    );
    const http = events.find(
      (event) => event.type === "network" && event.name === "http",
    );
    expect(views).toHaveLength(2);
    expect(http).toMatchObject({
      viewId: views[0]?.viewId,
      pageUrl: expect.stringMatching(/\/start$/),
    });
    expect(http?.viewId).not.toBe(views[1]?.viewId);
  });

  it("allows only one active client and permits reinitialization after destroy", async () => {
    installRuntime();
    const first = create();
    expect(() =>
      createTracera({
        serverUrl: "https://collector.test/api",
        accessKey: "other",
      }),
    ).toThrow(TraceraConfigError);
    await first.destroy();
    client = createTracera({
      serverUrl: "https://collector.test/api",
      accessKey: "other",
      integrations: { performance: false },
    });
    expect(client.getStatus().state).toBe("active");
  });

  it("rejects oversized request extensions before installing collectors", () => {
    installRuntime();
    expect(() => createTracera({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      requestExtensions: Object.fromEntries(
        Array.from({ length: 5 }, (_, index) => [
          `part${index}`,
          "x".repeat(3_900),
        ]),
      ),
    })).toThrow(TraceraConfigError);
  });

  it("restores a bounded RUM session across reload-style reinitialization", async () => {
    installRuntime();
    sessionStorage.clear();
    const first = create();
    let firstContext!: PluginContext;
    first.use({
      name: "session-reader",
      apiVersion: 1,
      setup(context) {
        firstContext = context;
      },
    });
    const sessionId = firstContext.getContext().sessionId;
    await first.destroy();

    client = createTracera({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: { performance: false, blankScreen: false },
    });
    let secondContext!: PluginContext;
    client.use({
      name: "session-reader",
      apiVersion: 1,
      setup(context) {
        secondContext = context;
      },
    });
    expect(secondContext.getContext().sessionId).toBe(sessionId);

    expect(client.resetSession()).toEqual({ status: "accepted" });
    expect(secondContext.getContext().sessionId).not.toBe(sessionId);
  });

  it.each([59_999, 24 * 60 * 60_000 + 1])(
    "rejects an out-of-range Session idle timeout of %i ms",
    (idleTimeoutMs) => {
      installRuntime();
      expect(() =>
        createTracera({
          serverUrl: "https://collector.test/api",
          accessKey: "public-access-key",
          session: { idleTimeoutMs },
        }),
      ).toThrow(TraceraConfigError);
    },
  );

  it("rotates the default 30-minute Session when the page becomes visible", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    history.replaceState({}, "", "/start?utm_source=first");
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
    });
    const changed = vi.fn();
    active.on("session-change", changed);
    const initialSessionId = active.getContext().sessionId;
    active.track("before-idle");
    await active.flush();

    history.replaceState({}, "", "/next?utm_source=second");
    now.mockReturnValue(1_000 + 30 * 60_000);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    active.track("after-idle");
    await active.flush();

    expect(active.getContext().sessionId).not.toBe(initialSessionId);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(
      (sentBodies[0] as { meta: { attribution?: unknown } }).meta.attribution,
    ).toEqual({ source: "first" });
    expect(
      (sentBodies.at(-1) as { meta: { attribution?: unknown } }).meta
        .attribution,
    ).toEqual({ source: "second" });
  });

  it("rotates attribution at the fixed 12-hour absolute Session boundary", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    history.replaceState({}, "", "/start?utm_source=first");
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      session: { idleTimeoutMs: 24 * 60 * 60_000 },
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
    });
    const initialSessionId = active.getContext().sessionId;
    active.track("before-absolute-boundary");
    await active.flush();

    history.replaceState({}, "", "/next?utm_source=second");
    now.mockReturnValue(1_000 + 12 * 60 * 60_000);
    active.track("absolute_boundary");
    await active.flush();

    expect(active.getContext().sessionId).not.toBe(initialSessionId);
    expect(
      (sentBodies[0] as { meta: { attribution?: unknown } }).meta.attribution,
    ).toEqual({ source: "first" });
    expect(
      (sentBodies.at(-1) as { meta: { attribution?: unknown } }).meta
        .attribution,
    ).toEqual({ source: "second" });
  });

  it("keeps a page-lifetime Session when browser storage is unavailable", () => {
    installRuntime();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    const active = create();
    const initialSessionId = active.getContext().sessionId;

    expect(active.track("storage_fallback")).toMatchObject({
      status: "accepted",
    });
    expect(active.getContext().sessionId).toBe(initialSessionId);
  });

  it("keeps the detail sampling decision stable for a restored session", async () => {
    installRuntime();
    sessionStorage.clear();
    const first = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      collection: { detailSessionSampleRate: 0 },
      integrations: { performance: false, blankScreen: false },
    });
    const firstSessionId = first.getContext().sessionId;
    await first.destroy();

    client = createTracera({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      collection: { detailSessionSampleRate: 1 },
      integrations: { performance: false, blankScreen: false },
    });
    const reports: ReportNotice[] = [];
    client.on(TRACERA_CLIENT_EVENT.REPORT, (notice) => reports.push(notice));
    client.track("sampling_evidence");
    await client.flush();

    expect(client.getContext().sessionId).toBe(firstSessionId);
    expect(reports[0]?.request.meta.collectionPolicy).toMatchObject({
      detailSessionSelected: false,
      detailSessionSampleRate: 0,
    });
  });

  it("keeps the default session stable when an authentication token rotates", async () => {
    installRuntime();
    sessionStorage.clear();
    const first = create({
      serverUrl: "https://collector.test/api",
      accessKey: "rotating-key-1",
      session: { scope: "checkout-web" },
      integrations: { performance: false, blankScreen: false },
    });
    const firstSession = first.getContext().sessionId;
    await first.destroy();

    client = createTracera({
      serverUrl: "https://collector.test/api",
      accessKey: "rotating-key-2",
      session: { scope: "checkout-web" },
      integrations: { performance: false, blankScreen: false },
    });
    expect(client.getContext().sessionId).toBe(firstSession);
  });

  it("treats the request-header hook result as final without restoring Access Key", async () => {
    const transportMock = vi.fn(
      async (input: RequestInfo | URL, _init?: RequestInit) =>
        String(input).endsWith("/api/collect")
          ? responseFor(null, 202)
          : responseFor("{}", 200),
    );
    const transport = transportMock as typeof fetch;
    installRuntime(transport);
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      hooks: {
        resolveRequestHeaders({ defaultHeaders }) {
          const headers = { ...defaultHeaders };
          delete headers["x-tracera-access-key"];
          headers.authorization = "Bearer tenant-token";
          headers["x-company-app-id"] = "app-1";
          return headers;
        },
      },
    });
    active.track("custom_authentication");
    await active.flush();
    const collectCall = transportMock.mock.calls.find(([input]) =>
      String(input).endsWith("/api/collect"),
    );
    const headers = new Headers(collectCall?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer tenant-token");
    expect(headers.get("x-company-app-id")).toBe("app-1");
    expect(headers.has("x-tracera-access-key")).toBe(false);
  });

  it("lets a custom-server client omit Tracera authentication entirely", async () => {
    const transportMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        responseFor(null, 202),
    );
    const transport = transportMock as typeof fetch;
    installRuntime(transport);
    const active = create({
      serverUrl: "https://collector.test/api",
      authentication: "custom",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
    });
    active.track("anonymous_custom_server");
    await active.flush();
    const headers = new Headers(transportMock.mock.calls[0]?.[1]?.headers);
    expect(headers.has("x-tracera-access-key")).toBe(false);
  });

  it("cancels a request-header hook failure without fallback or retry", async () => {
    const { transport } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "must-not-be-restored",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      hooks: {
        resolveRequestHeaders() {
          throw new Error("token unavailable");
        },
      },
    });
    active.track("header_hook_failure");
    await active.flush();
    expect(transport).not.toHaveBeenCalled();
    expect(active.getDiagnostics().entries).toContainEqual(
      expect.objectContaining({
        code: "REQUEST_HEADERS_HOOK_FAILED",
        count: 1,
      }),
    );
  });

  it("ends the old view once and immediately establishes the reset session view", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: true,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    expect(active.resetSession()).toEqual({ status: "accepted" });
    await active.flush();
    const requests = sentBodies as Array<{
      meta: { sessionId: string };
      events: Array<{
        name: string;
        viewId: string;
        data: Record<string, unknown>;
      }>;
    }>;
    const events = requests.flatMap((request) =>
      request.events.map((event) => ({
        ...event,
        sessionId: request.meta.sessionId,
      })),
    );
    const pageViews = events.filter((event) => event.name === "page_view");
    const durations = events.filter((event) => event.name === "page_end");
    expect(pageViews).toHaveLength(2);
    expect(durations).toHaveLength(1);
    expect(durations[0]).toMatchObject({
      viewId: pageViews[0]?.viewId,
      sessionId: pageViews[0]?.sessionId,
      data: { reason: "session_reset" },
    });
    expect(pageViews[1]?.sessionId).not.toBe(pageViews[0]?.sessionId);
    expect(pageViews[1]?.viewId).not.toBe(pageViews[0]?.viewId);
  });

  it("always establishes a fresh BFCache view inside the route dedupe window", async () => {
    const { sentBodies } = installRuntime();
    const sendBeacon = vi.fn<(url: string | URL, data?: BodyInit | null) => boolean>(
      () => true,
    );
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeacon,
    });
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: true,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true }),
    );
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    );
    await active.flush();
    const events = (
      sentBodies as Array<{
        events: Array<{
          name: string;
          viewId: string;
          data: Record<string, unknown>;
        }>;
      }>
    ).flatMap((request) => request.events);
    const pageViews = events.filter((event) => event.name === "page_view");
    const durations = events.filter((event) => event.name === "page_end");
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    expect(pageViews).toHaveLength(2);
    expect(pageViews[1]).toMatchObject({
      data: { navigationType: "back_forward" },
    });
    expect(pageViews[1]?.viewId).not.toBe(pageViews[0]?.viewId);
    expect(durations).toHaveLength(0);
    const beaconBody = sendBeacon.mock.calls[0]?.[1];
    expect(beaconBody).toBeInstanceOf(Blob);
    const beaconText = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => resolve(String(reader.result)));
      reader.addEventListener("error", () => reject(reader.error));
      reader.readAsText(beaconBody as Blob);
    });
    const beacon = JSON.parse(beaconText) as {
      event: { name: string; viewId: string; data: { reason: string } };
    };
    expect(beacon.event).toMatchObject({
      name: "page_end",
      viewId: pageViews[0]?.viewId,
      data: { reason: "bfcache" },
    });
  });

  it("settles exposure in the old view and resumes it in the next view", async () => {
    let observerCallback: IntersectionObserverCallback | undefined;
    class TestIntersectionObserver {
      constructor(callback: IntersectionObserverCallback) {
        observerCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
      readonly root = null;
      readonly rootMargin = "0px";
      readonly thresholds = [0.5];
    }
    vi.stubGlobal(
      "IntersectionObserver",
      TestIntersectionObserver as unknown as typeof IntersectionObserver,
    );
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: true,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: true,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    const target = document.createElement("div");
    document.body.appendChild(target);
    expect(active.exposureObserve(target, { id: "hero" })).toEqual({
      status: "accepted",
    });
    const entry = {
      target,
      isIntersecting: true,
      intersectionRatio: 1,
    } as unknown as IntersectionObserverEntry;
    observerCallback?.([entry], {} as IntersectionObserver);
    history.pushState({}, "", "/next-view");
    observerCallback?.(
      [{ ...entry, isIntersecting: false, intersectionRatio: 0 }],
      {} as IntersectionObserver,
    );
    await active.flush();
    const events = (
      sentBodies as Array<{
        events: Array<{ name: string; viewId: string }>;
      }>
    ).flatMap((request) => request.events);
    const pageViews = events.filter((event) => event.name === "page_view");
    const exposures = events.filter((event) => event.name === "exposure");
    expect(pageViews).toHaveLength(2);
    expect(exposures).toHaveLength(2);
    expect(exposures.map((event) => event.viewId)).toEqual(
      pageViews.map((event) => event.viewId),
    );
  });

  it("tracks explicit Shadow DOM clicks without collecting text content", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: true,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    const button = document.createElement("button");
    button.setAttribute("data-tracera-track-id", "checkout");
    button.textContent = "private button text";
    root.appendChild(button);
    document.body.appendChild(host);
    button.dispatchEvent(
      new MouseEvent("click", { bubbles: true, composed: true }),
    );
    await active.flush();
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]).toMatchObject({
      events: [
        {
          type: "interaction",
          name: "click",
          data: {
            trackingId: "checkout",
            trackingName: "checkout",
            trackingIdSource: "explicit",
            targetTag: "BUTTON",
          },
        },
      ],
    });
    expect(JSON.stringify(sentBodies[0])).not.toContain("private button text");
  });

  it("resolves the nearest tracked ancestor and exposes a stable targetPath", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: true,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    const outer = document.createElement("section");
    outer.setAttribute("data-tracera-track-id", "outer");
    const inner = document.createElement("div");
    inner.id = "nearest-tracked-node";
    inner.setAttribute("data-tracera-track-id", "inner");
    const leaf = document.createElement("button");
    inner.append(leaf);
    outer.append(inner);
    document.body.append(outer);

    const registered = document.createElement("div");
    const registeredLeaf = document.createElement("button");
    registered.append(registeredLeaf);
    document.body.append(registered);
    expect(
      active.clickRegister(registered, {
        id: "registered-parent",
        attributes: { source: "test" },
      }),
    ).toEqual({ status: "accepted" });

    leaf.click();
    registeredLeaf.click();
    document.createElement("button").click();
    await active.flush();

    const clicks = (
      sentBodies as Array<{
        events: Array<{
          name: string;
          data: Record<string, unknown>;
          attributes?: Record<string, unknown>;
        }>;
      }>
    ).flatMap((request) =>
      request.events.filter((event) => event.name === "click"),
    );
    expect(clicks).toHaveLength(2);
    expect(clicks[0]).toMatchObject({
      data: {
        trackingId: "inner",
        trackingIdSource: "explicit",
        targetTag: "BUTTON",
        targetPath: "div#nearest-tracked-node > button:nth-of-type(1)",
      },
    });
    expect(clicks[1]).toMatchObject({
      data: {
        trackingId: "registered-parent",
        trackingIdSource: "registered",
        targetTag: "BUTTON",
      },
      attributes: { source: "test" },
    });
  });

  it("restarts bounded blank-screen detection for every view", async () => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(
      document,
      "elementFromPoint",
    );
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => document.body,
    });
    try {
      const { sentBodies } = installRuntime();
      const active = create({
        serverUrl: "https://collector.test/api",
        accessKey: "public-access-key",
        integrations: {
          pageView: true,
          http: false,
          errors: false,
          performance: false,
          click: false,
          exposure: false,
          blankScreen: {
            threshold: 0.2,
            intervalMs: 1_000,
            maxDurationMs: 3_000,
            points: 4,
          },
        },
        batch: { flushIntervalMs: 60_000 },
      });
      await vi.advanceTimersByTimeAsync(2_000);
      history.pushState({}, "", "/blank-next");
      await vi.advanceTimersByTimeAsync(2_000);
      await active.flush();
      const events = (
        sentBodies as Array<{
          events: Array<{ name: string; viewId: string }>;
        }>
      ).flatMap((request) => request.events);
      const pageViews = events.filter((event) => event.name === "page_view");
      const blankScreens = events.filter(
        (event) => event.name === "blank_screen",
      );
      expect(pageViews).toHaveLength(2);
      expect(blankScreens).toHaveLength(2);
      expect(blankScreens.map((event) => event.viewId)).toEqual(
        pageViews.map((event) => event.viewId),
      );
    } finally {
      if (original) {
        Object.defineProperty(document, "elementFromPoint", original);
      } else {
        Reflect.deleteProperty(document, "elementFromPoint");
      }
      vi.useRealTimers();
    }
  });

  it("rolls back a failing plugin and supports a later valid installation", () => {
    installRuntime();
    const active = create();
    expect(
      active.use({
        name: "example",
        apiVersion: 1,
        setup(context) {
          context.onControl(() => undefined);
          throw new Error("boom");
        },
      }),
    ).toEqual({ ok: false, reason: "setup_failed" });
    const installed = active.use({
      name: "example",
      apiVersion: 1,
      setup: () => undefined,
    });
    expect(installed.ok).toBe(true);
  });

  it("keeps runtime-owned occurrence time out of the public plugin channel", () => {
    installRuntime();
    const active = create();
    let context!: PluginContext;
    active.use({
      name: "public-candidate",
      apiVersion: 1,
      setup(value) {
        context = value;
      },
    });
    expect(
      context.report({
        type: "custom",
        name: "forged_time",
        data: {},
        occurredAt: 1,
      } as never),
    ).toEqual({ status: "rejected", reason: "invalid_input" });
  });

  it("invalidates retained plugin contexts after dispose", () => {
    installRuntime();
    const active = create();
    const holder: { retained?: PluginContext } = {};
    const installed = active.use({
      name: "retained-context",
      apiVersion: 1,
      setup(context) {
        holder.retained = context;
      },
    });
    expect(installed.ok).toBe(true);
    const retained = holder.retained;
    if (!installed.ok || !retained) throw new Error("plugin was not installed");
    installed.dispose();
    expect(retained.signal({ value: true })).toEqual({
      status: "rejected",
      reason: "client_destroyed",
    });
  });

  it("notifies plugin destroy listeners before running reverse cleanup", async () => {
    installRuntime();
    const active = create();
    const calls: string[] = [];
    const first = active.use({
      name: "first",
      apiVersion: 1,
      setup(context) {
        context.onDestroy(() => calls.push("first:destroy"));
        return () => calls.push("first:cleanup");
      },
    });
    const second = active.use({
      name: "second",
      apiVersion: 1,
      setup(context) {
        context.onDestroy(() => calls.push("second:destroy"));
        return () => calls.push("second:cleanup");
      },
    });
    expect(first.ok && second.ok).toBe(true);
    await active.destroy();
    expect(calls).toEqual([
      "first:destroy",
      "second:destroy",
      "second:cleanup",
      "first:cleanup",
    ]);
  });

  it("rejects unsafe runtime inputs instead of throwing into the host", () => {
    installRuntime();
    const active = create();
    expect(() =>
      active.reportError(new Error("boom"), null as never),
    ).not.toThrow();
    expect(active.reportError(new Error("boom"), null as never)).toEqual({
      status: "rejected",
      reason: "invalid_input",
    });
    expect(active.reportMetric("metric", 1, null as never)).toEqual({
      status: "rejected",
      reason: "invalid_input",
    });
    expect(active.reportPageView(null as never)).toEqual({
      status: "rejected",
      reason: "invalid_input",
    });
    expect(active.setUser({ id: 42 as never })).toEqual({
      status: "rejected",
      reason: "invalid_input",
    });
  });

  it("adds bounded request extensions to the final Collect envelope", async () => {
    const { transport, sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      requestExtensions: { deployment: "private-cloud" },
    });
    active.track("extended");
    await expect(active.flush()).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledOnce();
    expect(sentBodies[0]).toMatchObject({
      extensions: { deployment: "private-cloud" },
    });
  });

  it("reads core collection policy once without adding delivery semantics", async () => {
    const transport = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/collect")) {
        return responseFor(JSON.stringify({
          success: true,
          message: "",
          code: "SUCCESS",
          result: {
            schemaVersion: 2,
            collectionPolicy: collectionPolicy({
              networkEnabled: false,
              errorEnabled: false,
            }),
            pluginControls: {},
          },
          timestamp: Date.now(),
          requestId: "request-1",
        }), 202);
      }
      return responseFor("{}", 200);
    }) as typeof fetch;
    installRuntime(transport);
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
    });
    const reports: ReportNotice[] = [];
    const collectionStates: Array<ReturnType<PluginContext["getCollectionState"]>> = [];
    active.use({
      name: "collection-state-test",
      apiVersion: 1,
      setup(context) {
        collectionStates.push(context.getCollectionState());
        context.onCollectionStateChange((state) => collectionStates.push(state));
      },
    });
    active.on(TRACERA_CLIENT_EVENT.REPORT, (notice) => reports.push(notice));
    active.track("single_attempt");
    await active.flush();
    active.track("after_policy");
    await active.flush();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(reports[0]?.request.meta.collectionPolicy?.appliedRevision).toBe(0);
    expect(reports[1]?.request.meta.collectionPolicy?.appliedRevision).toBe(1);
    expect(collectionStates[0]).toMatchObject({
      errorEnabled: true,
      policyRevision: 0,
    });
    expect(collectionStates.at(-1)).toMatchObject({
      errorEnabled: false,
      policyRevision: 1,
    });
  });

  it("fails closed when an installed plugin receives an invalid control", async () => {
    const transport = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/api/collect")) {
        return responseFor(JSON.stringify({
          success: true,
          message: "",
          code: "SUCCESS",
          result: {
            schemaVersion: 2,
            collectionPolicy: collectionPolicy(),
            pluginControls: {
              "controlled-test": "invalid",
              uninstalled: "invalid",
            },
          },
          timestamp: Date.now(),
          requestId: "request-1",
        }), 202);
      }
      return responseFor("{}", 200);
    }) as typeof fetch;
    installRuntime(transport);
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
    });
    const onControl = vi.fn();
    const cleanup = vi.fn();
    expect(active.use({
      name: "controlled-test",
      apiVersion: 1,
      setup(context) {
        context.onControl(onControl);
        return cleanup;
      },
    }).ok).toBe(true);

    active.track("invalid_plugin_control");
    await active.flush();

    expect(onControl).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(active.getDiagnostics().entries).toContainEqual(
      expect.objectContaining({
        code: "PLUGIN_CONTROL_INVALID",
        lastMessage: "controlled-test",
      }),
    );
  });

  it("uses Beacon only for one page_end and reports browser queue semantics", () => {
    installRuntime();
    const sendBeacon = vi.fn(
      (_url: string | URL, _data?: BodyInit | null) => true,
    );
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeacon,
    });
    const active = create();
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: false }),
    );
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: false }),
    );
    expect(sendBeacon).toHaveBeenCalledTimes(1);
    expect(String(sendBeacon.mock.calls[0]?.[0])).toBe(
      "https://collector.test/api/collect/beacon",
    );
    expect(active.getStatus().pageEndBeacon).toBe("queued_to_browser");
  });

  it("lets the narrow Beacon hook replace body authentication or drop the attempt", async () => {
    const sendBeacon = vi.fn(
      (_url: string | URL, _data?: BodyInit | null) => true,
    );
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeacon,
    });
    const beforeBeacon = vi.fn(() => ({
      extensions: { authentication: { token: "beacon-token" } },
    }));
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: { performance: false, blankScreen: false },
      hooks: { beforeBeacon },
    });
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: false }),
    );
    expect(beforeBeacon).toHaveBeenCalledWith({
      accessKey: "public-access-key",
    });
    expect(sendBeacon).toHaveBeenCalledOnce();
    expect(active.getStatus().pageEndBeacon).toBe("queued_to_browser");

    await active.destroy();
    client = null;
    const dropped = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: { performance: false, blankScreen: false },
      hooks: { beforeBeacon: () => null },
    });
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: false }),
    );
    expect(sendBeacon).toHaveBeenCalledOnce();
    expect(dropped.getStatus().pageEndBeacon).toBe("dropped_by_hook");
  });

  it("restores compare-owned patches on destroy", async () => {
    const { transport } = installRuntime();
    const active = create();
    expect(window.fetch).not.toBe(transport);
    await active.destroy();
    expect(window.fetch).toBe(transport);
  });

  it("freezes identity at capture time and splits changed context into a new batch", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      user: { id: "old-user", name: "旧用户" },
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    active.track("before_identity_change");
    active.setUser({ id: "new-user", name: "新用户" });
    active.track("after_identity_change");
    await active.flush();
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0]).toMatchObject({
      meta: { userId: "old-user", userName: "旧用户" },
      events: [{ name: "before_identity_change" }],
    });
    expect(sentBodies[1]).toMatchObject({
      meta: { userId: "new-user", userName: "新用户" },
      events: [{ name: "after_identity_change" }],
    });
  });

  it("caps checkRequest at 20 concurrent calls without delaying host fetch", async () => {
    const sentBodies: Array<{ events: Array<{ data: Record<string, unknown> }> }> = [];
    const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/collect")) {
        const request = parseCollectBody<{
          events: Array<{ data: Record<string, unknown> }>;
        }>(init);
        sentBodies.push(request);
        return responseFor(
          JSON.stringify({
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              schemaVersion: 2,
              collectionPolicy: collectionPolicy(),
              pluginControls: {},
            },
            timestamp: Date.now(),
            requestId: "request-1",
          }),
          202,
        );
      }
      return responseFor("{}", 200);
    }) as typeof fetch;
    installRuntime(transport);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const checkRequest = vi.fn(async () => {
      await gate;
      return { outcome: "success" as const };
    });
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: true,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
      hooks: { checkRequest },
    });
    const hostRequests = Array.from({ length: 21 }, (_, index) =>
      window.fetch(`https://business.test/request-${index}`),
    );
    await Promise.all(hostRequests);
    await vi.waitFor(() => expect(checkRequest).toHaveBeenCalledTimes(20));
    release();
    await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(21));
    await active.flush();
    const events = sentBodies.flatMap((body) => body.events);
    expect(events).toHaveLength(21);
    expect(
      events.filter(
        (event) =>
          event.data.outcomeSource === "sdk_default_after_hook_failure",
      ),
    ).toHaveLength(1);
    expect(active.getDiagnostics().entries).toContainEqual(
      expect.objectContaining({
        code: "CHECK_REQUEST_CONCURRENCY_LIMIT",
        count: 1,
      }),
    );
  });

  it("falls back instead of dropping an HTTP fact when checkRequest text is invalid", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: true,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { flushIntervalMs: 60_000 },
      hooks: {
        checkRequest: () => ({
          outcome: "success",
          message: "invalid\u0000message",
        }),
      },
    });
    await window.fetch("https://business.test/orders");
    await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(1));
    await active.flush();
    expect(sentBodies).toContainEqual(
      expect.objectContaining({
        events: [
          expect.objectContaining({
            data: expect.objectContaining({
              outcome: "success",
              outcomeSource: "sdk_default_after_hook_failure",
            }),
          }),
        ],
      }),
    );
    expect(active.getDiagnostics().entries).toContainEqual(
      expect.objectContaining({ code: "CHECK_REQUEST_FAILED", count: 1 }),
    );
  });

  it("isolates hostile Error getters from the global browser error path", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: true,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    const hostile = new Error("hidden");
    for (const key of ["name", "message", "stack", "cause"] as const) {
      Object.defineProperty(hostile, key, {
        configurable: true,
        get() {
          throw new Error(`blocked ${key}`);
        },
      });
    }
    expect(() =>
      window.dispatchEvent(
        new ErrorEvent("error", {
          error: hostile,
          message: "host failure",
          filename: "https://business.test/app.js",
          lineno: 1,
          colno: 2,
        }),
      ),
    ).not.toThrow();
    await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(1));
    await active.flush();
    expect(sentBodies).toContainEqual(
      expect.objectContaining({
        events: [
          expect.objectContaining({
            type: "error",
            data: expect.objectContaining({
              errorName: "Error",
              message: "[Unreadable error message]",
            }),
          }),
        ],
      }),
    );
  });

  it("structures real browser stack positions for rejected promises and manual errors", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: true,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    const rejection = new Error("promise failed");
    rejection.stack =
      "Error: promise failed\n    at submitOrder (https://business.test/assets/app.js?build=42:71:19)";
    const rejectionEvent = new Event("unhandledrejection") as Event & {
      reason: unknown;
    };
    Object.defineProperty(rejectionEvent, "reason", { value: rejection });
    window.dispatchEvent(rejectionEvent);

    const manual = new Error("manual failed");
    manual.stack =
      "handleCheckout@https://business.test/assets/checkout.js#runtime:33:7";
    active.reportError(manual);

    await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(2));
    await active.flush();
    const events = (
      sentBodies[0] as {
        events: Array<{ name: string; data: Record<string, unknown> }>;
      }
    ).events;
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "unhandled_rejection",
        data: expect.objectContaining({
          sourceUrl: "https://business.test/assets/app.js",
          line: 71,
          column: 19,
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "handled",
        data: expect.objectContaining({
          sourceUrl: "https://business.test/assets/checkout.js",
          line: 33,
          column: 7,
        }),
      }),
    );
  });

  it("omits an unavailable JavaScript source position instead of inventing zeroes", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: true,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    const error = new Error("position unavailable");
    error.stack = "Error: position unavailable";
    window.dispatchEvent(
      new ErrorEvent("error", { error, message: error.message }),
    );
    await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(1));
    await active.flush();
    const event = (
      sentBodies[0] as { events: Array<{ data: Record<string, unknown> }> }
    ).events[0];
    expect(event?.data).not.toHaveProperty("sourceUrl");
    expect(event?.data).not.toHaveProperty("line");
    expect(event?.data).not.toHaveProperty("column");
  });

  it("exposes at most 64 KiB of an allowed response body to checkRequest", async () => {
    const transport = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input).endsWith("/api/collect")) {
        return responseFor(
          JSON.stringify({
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              schemaVersion: 2,
              collectionPolicy: collectionPolicy(),
              pluginControls: {},
            },
            timestamp: Date.now(),
            requestId: "request-1",
          }),
          202,
        );
      }
      return new Response("x".repeat(64 * 1024 + 1), {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    }) as typeof fetch;
    installRuntime(transport);
    const bodies: Array<string | null> = [];
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: true,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
      hooks: {
        checkRequest: async (context) => {
          bodies.push(await context.readBody());
          return { outcome: "success" };
        },
      },
    });
    await window.fetch("https://business.test/large-response");
    await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(1));
    expect(bodies).toEqual([null]);
  });

  it("keeps artifact upload bound to the error capture session", async () => {
    Object.defineProperty(globalThis.crypto, "subtle", {
      configurable: true,
      value: {
        digest: vi.fn(async () => new Uint8Array(32).buffer),
      },
    });
    const ticketSessions: string[] = [];
    const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/artifacts/upload-tickets")) {
        const request = JSON.parse(String(init?.body)) as {
          artifactId: string;
          sessionId: string;
        };
        ticketSessions.push(request.sessionId);
        return responseFor(
          JSON.stringify({
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              status: "committed",
              artifactId: request.artifactId,
            },
            timestamp: Date.now(),
            requestId: "artifact-request",
          }),
          200,
        );
      }
      if (url.endsWith("/api/collect")) {
        return responseFor(
          JSON.stringify({
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              schemaVersion: 2,
              collectionPolicy: collectionPolicy(),
              pluginControls: {},
            },
            timestamp: Date.now(),
            requestId: "collect-request",
          }),
          202,
        );
      }
      return responseFor("{}", 200);
    }) as typeof fetch;
    installRuntime(transport);
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
    });
    let context!: PluginContext;
    active.use({
      name: "attachment-test",
      apiVersion: 1,
      setup(value) {
        context = value;
        value.artifacts.registerErrorAttachmentProvider(
          ({ uploadRecordScreen }) =>
            uploadRecordScreen(new TextEncoder().encode("{}")),
        );
      },
    });
    const capturedSession = context.getContext().sessionId;
    active.reportError(new Error("record me"));
    active.resetSession();
    expect(context.getContext().sessionId).not.toBe(capturedSession);
    await vi.waitFor(() => expect(ticketSessions).toHaveLength(1));
    expect(ticketSessions).toEqual([capturedSession]);
  });

  it("rejects beforeEvent attempts to change an error into another fact", async () => {
    const { sentBodies } = installRuntime();
    const provider = vi.fn(async () => null);
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { flushIntervalMs: 60_000 },
      hooks: {
        beforeEvent(event) {
          if (event.type !== "error") return event;
          return {
            ...event,
            type: "custom",
            name: "redacted_error",
            data: {},
          };
        },
      },
    });
    active.use({
      name: "attachment-transform-test",
      apiVersion: 1,
      setup(context) {
        context.artifacts.registerErrorAttachmentProvider(provider);
      },
    });
    expect(active.reportError(new Error("redact me"))).toMatchObject({
      status: "dropped",
      reason: "hook_failed",
    });
    await active.flush();
    expect(provider).not.toHaveBeenCalled();
    expect(sentBodies).toHaveLength(0);
  });

  it("keeps the base error when a plugin returns an invalid attachment", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    active.use({
      name: "invalid-attachment",
      apiVersion: 1,
      setup(context) {
        context.artifacts.registerErrorAttachmentProvider(async () =>
          ({ type: "record_screen", artifactId: "bad id" }) as never,
        );
      },
    });
    expect(active.reportError(new Error("keep me"))).toMatchObject({
      status: "accepted",
    });
    await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(1));
    await active.flush();
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]).toMatchObject({
      events: [{ type: "error", name: "handled" }],
    });
    expect(JSON.stringify(sentBodies[0])).not.toContain("attachments");
  });

  it("waits for already accepted attachment enrichment before flushing", async () => {
    const { sentBodies } = installRuntime();
    let release!: () => void;
    const attachmentReady = new Promise<void>((resolve) => {
      release = resolve;
    });
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    active.use({
      name: "delayed-attachment",
      apiVersion: 1,
      setup(context) {
        context.artifacts.registerErrorAttachmentProvider(async () => {
          await attachmentReady;
          return null;
        });
      },
    });
    expect(active.reportError(new Error("wait for me"))).toMatchObject({
      status: "accepted",
    });
    const flushing = active.flush();
    await Promise.resolve();
    expect(sentBodies).toHaveLength(0);
    release();
    await flushing;
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]).toMatchObject({
      events: [{ type: "error", name: "handled" }],
    });
  });

  it("publishes immutable local capture and context notifications with disposers", async () => {
    installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    const captures = vi.fn();
    const removed = vi.fn();
    const views = vi.fn();
    const sessions = vi.fn();
    active.on("capture", captures);
    const disposeRemoved = active.on("capture", removed);
    active.on("view-change", views);
    active.on("session-change", sessions);
    disposeRemoved();

    const initial = active.getContext();
    const result = active.track("checkout", { total: 10 });
    active.reportPageView({ route: "/orders" });
    active.resetSession();

    await vi.waitFor(() => {
      expect(captures).toHaveBeenCalled();
      expect(views).toHaveBeenCalledTimes(2);
      expect(sessions).toHaveBeenCalledOnce();
    });
    expect(removed).not.toHaveBeenCalled();
    expect(captures).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: result.status,
        type: "custom",
        name: "checkout",
      }),
    );
    expect(Object.isFrozen(captures.mock.calls[0]?.[0])).toBe(true);
    expect(active.getContext().clientId).toBe(initial.clientId);
    expect(active.getContext().sessionId).not.toBe(initial.sessionId);
  });

  it("bounds local observers so listeners cannot grow without limit", async () => {
    installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
    });
    const listener = vi.fn();
    for (let index = 0; index < 65; index += 1) {
      active.on("status", () => listener(index));
    }
    await active.destroy();
    expect(listener).toHaveBeenCalledTimes(128);
  });

  it("does not turn a repeating plugin signal into interval polling", async () => {
    vi.useFakeTimers();
    try {
      const { sentBodies } = installRuntime();
      const active = create({
        serverUrl: "https://collector.test/api",
        accessKey: "public-access-key",
        integrations: {
          pageView: false,
          http: false,
          errors: false,
          performance: false,
          click: false,
          exposure: false,
        },
        batch: { flushIntervalMs: 1_000 },
      });
      let context!: PluginContext;
      active.use({
        name: "presence-test",
        apiVersion: 1,
        setup(value) {
          context = value;
          value.signal({ action: "presence" }, { repeat: true });
        },
      });
      await context.flush();
      expect(sentBodies).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sentBodies).toHaveLength(1);
      active.track("real_telemetry");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sentBodies).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("observes fetch with zero side effects on AbortError, Response identity, and already-consumed bodies", async () => {
    const abortError = new DOMException("Aborted by caller", "AbortError");
    const customResponse = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const sentBodies: Array<{ events: Array<{ name: string; data: Record<string, unknown> }> }> = [];
    const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/collect")) {
        sentBodies.push(parseCollectBody(init));
        return responseFor(
          JSON.stringify({
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              schemaVersion: 2,
              collectionPolicy: collectionPolicy(),
              pluginControls: {},
            },
            timestamp: Date.now(),
            requestId: "req-fetch-test",
          }),
          202,
        );
      }
      if (url.includes("/abort-me")) {
        throw abortError;
      }
      return customResponse;
    }) as typeof fetch;
    installRuntime(baseFetch);
    const readBodies: Array<string | null> = [];
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: true,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
      hooks: {
        checkRequest: async (ctx) => {
          readBodies.push(await ctx.readBody());
          return { outcome: "success" };
        },
      },
    });

    const controller = new AbortController();
    controller.abort();
    await expect(
      window.fetch("https://business.test/abort-me", { signal: controller.signal }),
    ).rejects.toBe(abortError);

    const res = await window.fetch("https://business.test/ok");
    expect(res).toBe(customResponse);
    // Caller immediately consumes body before setTimeout(0) checkRequest runs:
    expect(await res.json()).toEqual({ ok: true });
    expect(res.bodyUsed).toBe(true);

    await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(2));
    await active.flush();
    // Synchronous pre-return clone allows both caller and checkRequest to read body safely.
    expect(readBodies).toEqual([null, '{"ok":true}']);
    const events = sentBodies.flatMap((b) => b.events);
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "http",
        data: expect.objectContaining({
          url: "https://business.test/abort-me",
          transportState: "aborted",
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        name: "http",
        data: expect.objectContaining({
          url: "https://business.test/ok",
          transportState: "completed",
          status: 200,
        }),
      }),
    );
  });

  it("commits (url, route, pageIdentity) atomically when SPA navigation coincides with idle session rotation", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { sentBodies } = installRuntime();
    const resolvedPairs: Array<{ pageUrl?: string; route?: string }> = [];
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      session: { idleTimeoutMs: 60_000 },
      integrations: {
        pageView: true,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
      hooks: {
        resolvePageIdentity(loc) {
          resolvedPairs.push({ ...loc });
          return loc.route ? { key: `id:${loc.route}`, name: loc.route } : undefined;
        },
      },
    });
    const firstSession = active.getContext().sessionId;

    // Idle timeout expires right before SPA navigation to /orders/99
    now.mockReturnValue(65_000);
    history.pushState({}, "", "/orders/99");
    await active.flush();

    expect(active.getContext().sessionId).not.toBe(firstSession);
    expect(active.getContext()).toMatchObject({
      pageUrl: expect.stringMatching(/\/orders\/99$/),
      route: "/orders/99",
      pageIdentity: { key: "id:/orders/99", name: "/orders/99" },
    });
    // Every resolved pair must have matching URL pathname and route (no torn pair!)
    for (const pair of resolvedPairs) {
      expect(new URL(pair.pageUrl!).pathname).toBe(pair.route);
    }
    const events = (
      sentBodies as Array<{
        meta: { sessionId: string };
        events: Array<{
          name: string;
          pageUrl?: string;
          route?: string;
          pageIdentity?: { key: string };
          data: Record<string, unknown>;
        }>;
      }>
    ).flatMap((body) =>
      body.events.map((event) => ({ ...event, sessionId: body.meta.sessionId })),
    );
    const pageViews = events.filter((e) => e.name === "page_view");
    expect(pageViews).toHaveLength(2);
    expect(pageViews[1]).toMatchObject({
      sessionId: active.getContext().sessionId,
      route: "/orders/99",
      pageIdentity: { key: "id:/orders/99" },
    });
  });

  it("attaches bundlePath, line, column, and debugId from __TRACERA_DEBUG_IDS__ and _debugIds on JS errors", async () => {
    const { sentBodies } = installRuntime();
    const g = globalThis as Record<string, unknown>;
    const prevTraceraIds = g.__TRACERA_DEBUG_IDS__;
    const prevStdIds = g._debugIds;
    g.__TRACERA_DEBUG_IDS__ = {
      "assets/app-abc.js": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    };
    g._debugIds = {
      "Error\n    at https://business.test/assets/chunk-xyz.js:1:1":
        "12345678-1234-4123-8123-123456789abc",
    };
    try {
      const active = create({
        serverUrl: "https://collector.test/api",
        accessKey: "public-access-key",
        integrations: {
          pageView: false,
          http: false,
          errors: true,
          performance: false,
          click: false,
          exposure: false,
          blankScreen: false,
        },
        batch: { flushIntervalMs: 60_000 },
      });
      const err1 = new Error("app failure");
      err1.stack =
        "Error: app failure\n    at checkout (https://business.test/assets/app-abc.js:120:15)\n    at runChunk (https://business.test/assets/chunk-xyz.js:44:3)";
      window.dispatchEvent(
        new ErrorEvent("error", {
          error: err1,
          message: err1.message,
          filename: "https://business.test/assets/app-abc.js",
          lineno: 120,
          colno: 15,
        }),
      );
      await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(1));
      await active.flush();
      const event = (
        sentBodies[0] as { events: Array<{ data: Record<string, unknown> }> }
      ).events[0];
      expect(event?.data).toMatchObject({
        bundlePath: "assets/app-abc.js",
        debugId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        sourceUrl: "https://business.test/assets/app-abc.js",
        line: 120,
        column: 15,
        frames: [
          expect.objectContaining({
            bundlePath: "assets/app-abc.js",
            functionName: "checkout",
            line: 120,
            column: 15,
            debugId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          }),
          expect.objectContaining({
            bundlePath: "assets/chunk-xyz.js",
            functionName: "runChunk",
            line: 44,
            column: 3,
            debugId: "12345678-1234-4123-8123-123456789abc",
          }),
        ],
      });
    } finally {
      if (prevTraceraIds === undefined) delete g.__TRACERA_DEBUG_IDS__;
      else g.__TRACERA_DEBUG_IDS__ = prevTraceraIds;
      if (prevStdIds === undefined) delete g._debugIds;
      else g._debugIds = prevStdIds;
    }
  });

  it("enforces <= 48 KiB keepalive payload budget on visibilitychange hidden flush", async () => {
    const keepaliveCalls: Array<{ bytes: number; keepalive?: boolean | undefined }> = [];
    const baseFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      keepaliveCalls.push({
        bytes: Buffer.byteLength(String(init?.body ?? ""), "utf8"),
        keepalive: init?.keepalive,
      });
      return responseFor("{}", 202);
    }) as typeof fetch;
    installRuntime(baseFetch);
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible");
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
    });
    for (let i = 0; i < 4; i += 1) {
      active.track("heavy_event", {
        seq: i,
        a: "a".repeat(3_500),
        b: "b".repeat(3_500),
        c: "c".repeat(3_500),
        d: "d".repeat(3_500),
      });
    }
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(keepaliveCalls.length).toBeGreaterThan(0));
    expect(keepaliveCalls.every((c) => c.keepalive === true)).toBe(true);
    expect(
      keepaliveCalls.reduce((sum, c) => sum + c.bytes, 0),
    ).toBeLessThanOrEqual(48 * 1024);
    expect(active.getStatus().queueEvents).toBeGreaterThan(0);
  });

  it("propagates appVersion in collect meta and captures outbound request headers for fetch and XHR", async () => {
    const sentBodies: unknown[] = [];
    const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/collect")) {
        sentBodies.push(parseCollectBody(init));
        return responseFor("{}", 202);
      }
      return responseFor("error", 500);
    }) as typeof fetch;
    installRuntime(baseFetch);
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      appVersion: "2.3.4",
      integrations: {
        pageView: false,
        http: true,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    await window.fetch("https://business.test/api/checkout", {
      method: "POST",
      headers: {
        "x-request-id": "req-browser-out-1",
        traceparent: "00-0123456789abcdef0123456789abcdef-00f067aa0ba902b7-01",
      },
    });
    await vi.waitFor(() => expect(active.getStatus().queueEvents).toBe(1));
    await active.flush();
    const request = sentBodies[0] as {
      meta: { appVersion?: string };
      events: Array<{ name: string; data: Record<string, unknown> }>;
    };
    expect(request.meta.appVersion).toBe("2.3.4");
    const httpEvent = request.events.find((e) => e.name === "http");
    expect(httpEvent?.data).toMatchObject({
      status: 500,
      requestId: "req-browser-out-1",
      traceId: "0123456789abcdef0123456789abcdef",
    });
  });

  it("defers storage and collection while opted out until optIn() is called", async () => {
    localStorage.clear();
    sessionStorage.clear();
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      optOut: true,
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    expect(active.isOptedOut()).toBe(true);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(active.track("blocked")).toMatchObject({
      status: "dropped",
      reason: "opted_out",
    });
    active.optIn();
    expect(active.isOptedOut()).toBe(false);
    expect(active.track("allowed")).toMatchObject({ status: "accepted" });
    await active.flush();
    expect(sentBodies).toHaveLength(1);
    expect(
      (sentBodies[0] as { events: Array<{ name: string }> }).events.map(
        (e) => e.name,
      ),
    ).toEqual(["allowed"]);
  });

  it("keeps sessionId on anonymous->first login and rotates sessionId on clearUser() or user switch", async () => {
    sessionStorage.clear();
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    const anonSession = active.getContext().sessionId;
    active.addBreadcrumb({ category: "custom", message: "before-login" });
    active.setUser({ id: "user-a", name: "Alice" });
    expect(active.getContext().sessionId).toBe(anonSession);
    active.reportError(new Error("user-a-boom"), {
      fingerprint: ["checkout", "step-2"],
    });
    await active.flush();

    active.clearUser();
    const afterLogoutSession = active.getContext().sessionId;
    expect(afterLogoutSession).not.toBe(anonSession);

    active.setUser({ id: "user-b", name: "Bob" });
    expect(active.getContext().sessionId).toBe(afterLogoutSession);

    active.setUser({ id: "user-c", name: "Carol" });
    expect(active.getContext().sessionId).not.toBe(afterLogoutSession);

    const errEvent = (
      sentBodies[0] as {
        events: Array<{
          name: string;
          data: {
            fingerprint?: string[];
            breadcrumbs?: Array<{ message: string }>;
          };
        }>;
      }
    ).events.find((e) => e.name === "handled");
    expect(errEvent?.data.fingerprint).toEqual(["checkout", "step-2"]);
    expect(errEvent?.data.breadcrumbs?.some((b) => b.message === "before-login")).toBe(
      true,
    );
  });

  it("gzip-compresses large collect payloads and retries 429 respecting Retry-After", async () => {
    let attempts = 0;
    let sawGzip = false;
    const sentBodies: Array<{ events: unknown[] }> = [];
    const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/collect")) {
        attempts += 1;
        const headers = new Headers(init?.headers);
        if (headers.get("content-encoding") === "gzip") {
          sawGzip = true;
        }
        if (attempts === 1) {
          return new Response("{}", {
            status: 429,
            headers: { "retry-after": "0" },
          });
        }
        sentBodies.push(parseCollectBody(init));
        return responseFor(
          JSON.stringify({
            success: true,
            message: "",
            code: "SUCCESS",
            result: {
              schemaVersion: 2,
              collectionPolicy: collectionPolicy(),
              pluginControls: {},
            },
            timestamp: Date.now(),
            requestId: "req-gzip",
          }),
          202,
        );
      }
      return responseFor("{}", 200);
    }) as typeof fetch;
    installRuntime(transport);
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { maxEvents: 20, flushIntervalMs: 60_000 },
    });
    for (let i = 0; i < 12; i += 1) {
      active.track("bulk_evt", { index: i, padding: "a".repeat(250) });
    }
    await active.flush();
    expect(attempts).toBe(2);
    expect(sawGzip).toBe(true);
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]?.events).toHaveLength(12);
  });

  it("fails fast without retry backoff when collect fetch rejects at the network layer", async () => {
    let attempts = 0;
    const transport = vi.fn(async () => {
      attempts += 1;
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    installRuntime(transport);
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { maxEvents: 10, flushIntervalMs: 60_000 },
    });
    active.track("offline_evt", { ok: true });
    await active.flush();
    expect(attempts).toBe(1);
  });

  it("preserves console.error(Error) stack and provides Vue/React framework helpers", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: true,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    console.error(new TypeError("console boom"));
    const vueHandler = createVueErrorHandler(active);
    vueHandler(new Error("vue boom"), { $options: { name: "OrderCard" } }, "render");
    captureReactError(active, new Error("react boom"), {
      componentStack: "\n    at CheckoutButton\n    at App",
    });
    await active.flush();
    const events = (
      sentBodies as Array<{
        events: Array<{
          type: string;
          name: string;
          data: Record<string, unknown>;
          attributes?: Record<string, unknown>;
        }>;
      }>
    ).flatMap((b) => b.events);
    const consoleErr = events.find((e) => e.name === "console");
    expect(consoleErr?.data.errorName).toBe("TypeError");
    expect(typeof consoleErr?.data.stack).toBe("string");
    expect(
      events.some(
        (e) =>
          e.name === "handled" &&
          e.attributes?.framework === "vue" &&
          e.attributes?.componentName === "OrderCard",
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.name === "handled" && e.attributes?.framework === "react",
      ),
    ).toBe(true);
  });

  it("captures and flushes errors even when the breadcrumb buffer is full of structured HTTP/click entries", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: true,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    for (let index = 0; index < 20; index += 1) {
      active.addBreadcrumb({
        category: "http",
        level: index % 4 === 0 ? "error" : "info",
        message: `GET https://api.example.test/orders/${index} -> 200 (15ms)`,
        data: {
          method: "GET",
          status: 200,
          durationMs: 15,
          outcome: "success",
        },
      });
    }
    const result = active.reportError(new Error("error after rich breadcrumbs"), {
      attributes: { scenario: "full-breadcrumbs" },
    });
    expect(result.status).toBe("accepted");
    console.error("console error after rich breadcrumbs");
    await active.flush();
    const events = (
      sentBodies as Array<{
        events: Array<{
          type: string;
          name: string;
          data: { breadcrumbs?: unknown[] };
        }>;
      }>
    ).flatMap((body) => body.events);
    const handled = events.find((event) => event.type === "error" && event.name === "handled");
    const consoleErr = events.find((event) => event.type === "error" && event.name === "console");
    expect(handled?.data.breadcrumbs).toHaveLength(20);
    expect(consoleErr?.data.breadcrumbs).toHaveLength(20);
  });

  it("supports inline page name/key in reportPageView and normalizes serverUrl without /api", async () => {
    const sentBodies: unknown[] = [];
    const transportMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "https://collector.test/api/collect" && init?.body) {
        sentBodies.push(JSON.parse(String(init.body)));
        return responseFor(null, 202);
      }
      return responseFor("{}", 200);
    });
    installRuntime(transportMock as typeof fetch);
    const active = create({
      serverUrl: "https://collector.test",
      accessKey: "public-access-key",
      environment: "staging",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    expect(
      active.reportPageView({
        route: "/orders/:id",
        name: "订单详情",
      }).status,
    ).toBe("accepted");
    expect(active.getContext().pageIdentity).toEqual({
      key: "/orders/:id",
      name: "订单详情",
    });
    expect(active.getContext().environment).toBe("staging");
    await active.flush();
    expect(sentBodies).toHaveLength(1);
    const body = sentBodies[0] as {
      meta: Record<string, unknown>;
      events: Array<Record<string, unknown>>;
    };
    expect(body.meta.environment).toBe("staging");
    expect(body.meta).not.toHaveProperty("serviceName");
    expect(body.events[0]?.pageIdentity).toEqual({
      key: "/orders/:id",
      name: "订单详情",
    });
  });

  it("never records breadcrumbs while opted out and clears stale breadcrumbs on optIn", async () => {
    const { sentBodies } = installRuntime();
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: true,
        http: false,
        errors: false,
        performance: false,
        click: true,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    const button = document.createElement("button");
    button.setAttribute("data-tracera-track-id", "before-optout");
    document.body.appendChild(button);
    button.click();
    active.optOut();
    history.pushState({}, "", "/secret-while-opted-out");
    button.click();
    history.pushState({}, "", "/public-after-optin");
    active.optIn();
    active.reportError(new Error("after optIn"));
    await active.flush();
    const errors = (
      sentBodies as Array<{ events: Array<{ type: string; name: string; data: Record<string, unknown> }> }>
    ).flatMap((req) => req.events.filter((e) => e.type === "error" && e.name === "handled"));
    expect(errors).toHaveLength(1);
    const crumbs = (errors[0]?.data.breadcrumbs as Array<{ category: string }> | undefined) ?? [];
    // Only the page the user is on when consent is granted may appear.
    expect(crumbs.map((crumb) => crumb.category)).toEqual(["navigation"]);
    expect(JSON.stringify(crumbs)).toContain("/public-after-optin");
    expect(JSON.stringify(errors[0])).not.toContain("/secret-while-opted-out");
  });

  it("reuses one stable x-request-id across 503 retries for server-side deduplication", async () => {
    const observedRequestIds: string[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      observedRequestIds.push(headers["x-request-id"] ?? "");
      if (observedRequestIds.length === 1) {
        return new Response(JSON.stringify({ success: false, code: "SERVICE_UNAVAILABLE" }), {
          status: 503,
          headers: { "retry-after": "0", "content-type": "application/json" },
        });
      }
      return new Response("", { status: 202 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const active = create({
      serverUrl: "https://collector.test/api",
      accessKey: "public-access-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { flushIntervalMs: 60_000 },
    });
    active.track("retry_idempotency_test", { step: 1 });
    await active.flush();
    expect(observedRequestIds).toHaveLength(2);
    expect(observedRequestIds[0]).toMatch(/^req-/);
    expect(observedRequestIds[1]).toBe(observedRequestIds[0]);
  });
});
