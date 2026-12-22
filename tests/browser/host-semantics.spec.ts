import { gunzipSync } from "node:zlib";
import { expect, test, type Request } from "@playwright/test";

function parseCollectRequest<T>(request: Request): T {
  const raw = request.postDataBuffer();
  if (!raw) throw new Error("COLLECT_REQUEST_BODY_MISSING");
  const isGzip =
    request.headers()["content-encoding"]?.toLowerCase() === "gzip" ||
    (raw.byteLength >= 2 && raw[0] === 0x1f && raw[1] === 0x8b);
  const text = (isGzip ? gunzipSync(raw) : raw).toString("utf8");
  return JSON.parse(text) as T;
}

test.beforeEach(async ({ page }) => {
  await page.route("https://collector.example/api/collect", async (route) => {
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        success: true,
        message: "",
        code: "SUCCESS",
        result: {
          schemaVersion: 2,
          pluginControls: {},
        },
        timestamp: Date.now(),
        requestId: "req-browser",
      }),
    });
  });
  await page.goto("/tests/browser/fixture/");
});

test("never emits an incomplete navigation timing fact", async ({ page }) => {
  const collectBodies: Array<{
    events: Array<{
      type: string;
      name: string;
      data: Record<string, unknown>;
    }>;
  }> = [];
  page.on("request", (request) => {
    if (
      request.url() === "https://collector.example/api/collect" &&
      request.method() === "POST"
    ) {
      collectBodies.push(parseCollectRequest(request));
    }
  });
  const timing = await page.evaluate(async () => {
    const api = (
      globalThis as unknown as {
        Tracera: { createTracera: (options: unknown) => any };
      }
    ).Tracera;
    const client = api.createTracera({
      serverUrl: "https://collector.example/api",
      accessKey: "public-browser-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: {
          navigation: true,
          resource: false,
          webVitals: false,
        },
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    await client.flush();
    await client.destroy();
    const entry = performance.getEntriesByType(
      "navigation",
    )[0] as PerformanceNavigationTiming | undefined;
    return {
      durationMs: entry?.duration ?? 0,
      complete: Boolean(entry && entry.loadEventEnd > 0),
      domParseMs: entry ? entry.domInteractive - entry.responseEnd : 0,
    };
  });

  const navigationEvents = collectBodies.flatMap((body) =>
    body.events.filter(
      (event) =>
        event.type === "performance" && event.name === "navigation",
    ),
  );
  for (const navigation of navigationEvents) {
    expect(navigation.data.durationMs).toEqual(expect.any(Number));
    expect(Number(navigation.data.durationMs)).toBeGreaterThan(0);
    expect(navigation.data.domParseMs).toEqual(expect.any(Number));
    expect(navigation.data).not.toHaveProperty("loadMs");
    expect(navigation.data).not.toHaveProperty("ttfbMs");
  }
  expect(
    navigationEvents,
    `browser navigation timing: ${JSON.stringify(timing)}`,
  ).toHaveLength(timing.durationMs > 0 && timing.complete ? 1 : 0);
});

test("preserves fetch resolution and supports destroy/reinitialization", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const api = (
      globalThis as unknown as {
        Tracera: { createTracera: (options: unknown) => any };
      }
    ).Tracera;
    const originalFetch = window.fetch;
    const client = api.createTracera({
      serverUrl: "https://collector.example/api",
      accessKey: "public-browser-key",
      integrations: { performance: false, blankScreen: false },
      batch: { maxEvents: 1, flushIntervalMs: 60_000 },
    });
    let duplicateFailed = false;
    try {
      api.createTracera({
        serverUrl: "https://collector.example/api",
        accessKey: "second",
      });
    } catch {
      duplicateFailed = true;
    }
    const response = await fetch("data:text/plain,host-ok");
    const text = await response.text();
    await client.flush();
    await client.destroy();
    const restored = window.fetch === originalFetch;
    const next = api.createTracera({
      serverUrl: "https://collector.example/api",
      accessKey: "public-browser-key",
      integrations: {
        pageView: false,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
    });
    await next.destroy();
    return { duplicateFailed, text, restored, state: next.getStatus().state };
  });
  expect(result).toEqual({
    duplicateFailed: true,
    text: "host-ok",
    restored: true,
    state: "destroyed",
  });
});

test("pagehide beacon contains only one page_end and never drains the normal queue", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const bodies: string[] = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: (_url: string, body: Blob) => {
        void body.text().then((value) => bodies.push(value));
        return true;
      },
    });
    const api = (
      globalThis as unknown as {
        Tracera: { createTracera: (options: unknown) => any };
      }
    ).Tracera;
    const client = api.createTracera({
      serverUrl: "https://collector.example/api",
      accessKey: "public-browser-key",
      integrations: {
        pageView: true,
        http: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
    });
    client.track("pending_normal_event", { value: 1 });
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const status = client.getStatus();
    await client.destroy();
    return { bodies, status };
  });
  expect(result.bodies).toHaveLength(1);
  const body = JSON.parse(result.bodies[0]!);
  expect(body.event).toMatchObject({
    type: "view",
    name: "page_end",
    data: { reason: "pagehide" },
  });
  expect(body.events).toBeUndefined();
  expect(body.accessKey).toBe("public-browser-key");
  expect(result.status.queueEvents).toBe(2);
  expect(result.status.pageEndBeacon).toBe("queued_to_browser");
});

test("preserves console, global error, and History host semantics", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const api = (
      globalThis as unknown as {
        Tracera: { createTracera: (options: unknown) => any };
      }
    ).Tracera;
    const originalPush = history.pushState;
    const originalReplace = history.replaceState;
    const consoleFailure = new Error("host-console-error");
    const calls: Array<{ sameThis: boolean; value: string }> = [];
    const hostConsoleError = function (this: Console, value: unknown) {
      calls.push({
        sameThis: this === console,
        value: typeof value === "string" ? value : "host-object",
      });
      if (value === "host-value") throw consoleFailure;
    };
    console.error = hostConsoleError;
    let errorEvents = 0;
    const hostErrorListener = (event: ErrorEvent) => {
      errorEvents += 1;
      event.preventDefault();
    };
    window.addEventListener("error", hostErrorListener);
    const client = api.createTracera({
      serverUrl: "https://collector.example/api",
      accessKey: "public-browser-key",
      integrations: { performance: false, blankScreen: false },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
    });
    let sameThrown = false;
    try {
      console.error("host-value");
    } catch (error) {
      sameThrown = error === consoleFailure;
    }
    let sdkFormattingEscaped = false;
    try {
      console.error({
        toString() {
          throw new Error("sdk-formatting-must-not-escape");
        },
      });
    } catch {
      sdkFormattingEscaped = true;
    }
    const dispatchResult = window.dispatchEvent(
      new ErrorEvent("error", {
        cancelable: true,
        message: "host-window-error",
        error: new Error("host-window-error"),
      }),
    );
    const pushResult = history.pushState(
      { host: true },
      "",
      "/history-contract",
    );
    const pathname = location.pathname;
    await client.destroy();
    window.removeEventListener("error", hostErrorListener);
    return {
      calls,
      sameThrown,
      sdkFormattingEscaped,
      dispatchResult,
      errorEvents,
      pushReturnsUndefined: pushResult === undefined,
      pathname,
      consoleRestored: console.error === hostConsoleError,
      pushRestored: history.pushState === originalPush,
      replaceRestored: history.replaceState === originalReplace,
    };
  });
  expect(result).toEqual({
    calls: [
      { sameThis: true, value: "host-value" },
      { sameThis: true, value: "host-object" },
    ],
    sameThrown: true,
    sdkFormattingEscaped: false,
    dispatchResult: false,
    errorEvents: 1,
    pushReturnsUndefined: true,
    pathname: "/history-contract",
    consoleRestored: true,
    pushRestored: true,
    replaceRestored: true,
  });
});

test("structures a real unhandled-rejection stack without changing host dispatch", async ({
  page,
}) => {
  const collectRequest = page.waitForRequest(
    (request) =>
      request.url() === "https://collector.example/api/collect" &&
      request.method() === "POST",
  );
  const dispatchResult = await page.evaluate(async () => {
    const api = (
      globalThis as unknown as {
        Tracera: { createTracera: (options: unknown) => any };
      }
    ).Tracera;
    const client = api.createTracera({
      serverUrl: "https://collector.example/api",
      accessKey: "public-browser-key",
      integrations: {
        pageView: false,
        http: false,
        errors: true,
        performance: false,
        click: false,
        exposure: false,
        blankScreen: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
    });
    const rejection = (
      globalThis as typeof globalThis & {
        createTraceraBrowserSourceError: () => Error;
      }
    ).createTraceraBrowserSourceError();
    const dispatched = window.dispatchEvent(
      new PromiseRejectionEvent("unhandledrejection", {
        promise: Promise.resolve(),
        reason: rejection,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    await client.flush();
    await client.destroy();
    return dispatched;
  });
  const body = parseCollectRequest<{
    events: Array<{ name: string; data: Record<string, unknown> }>;
  }>(await collectRequest);
  const event = body.events.find(
    (candidate) => candidate.name === "unhandled_rejection",
  );
  expect(dispatchResult).toBe(true);
  expect(event?.data).toMatchObject({
    errorName: "Error",
    message: "browser rejection source",
  });
  expect(event?.data.sourceUrl).toMatch(
    /^http:\/\/127\.0\.0\.1:4178\/tests\/browser\/fixture\//u,
  );
  expect(event?.data.line).toEqual(expect.any(Number));
  expect(event?.data.column).toEqual(expect.any(Number));
});

test("preserves XHR callbacks, listeners, status, and abort", async ({
  page,
}) => {
  await page.route("https://business.example/xhr", async (route) => {
    await route.fulfill({
      status: 201,
      body: "host-xhr",
      headers: {
        "content-type": "text/plain",
        "access-control-allow-origin": "*",
      },
    });
  });
  const result = await page.evaluate(async () => {
    const api = (
      globalThis as unknown as {
        Tracera: { createTracera: (options: unknown) => any };
      }
    ).Tracera;
    const client = api.createTracera({
      serverUrl: "https://collector.example/api",
      accessKey: "public-browser-key",
      integrations: {
        pageView: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
    });
    const completed = await new Promise<Record<string, unknown>>((resolve) => {
      const xhr = new XMLHttpRequest();
      let propertyCalls = 0;
      let listenerCalls = 0;
      let propertyThis = false;
      xhr.onloadend = function () {
        propertyCalls += 1;
        propertyThis = this === xhr;
        setTimeout(
          () =>
            resolve({
              propertyCalls,
              listenerCalls,
              propertyThis,
              status: xhr.status,
              text: xhr.responseText,
            }),
          0,
        );
      };
      xhr.addEventListener("loadend", () => {
        listenerCalls += 1;
      });
      xhr.open("GET", "https://business.example/xhr");
      xhr.send();
    });
    const aborted = await new Promise<Record<string, unknown>>((resolve) => {
      const xhr = new XMLHttpRequest();
      let abortCalls = 0;
      let loadCalls = 0;
      xhr.addEventListener("abort", () => {
        abortCalls += 1;
      });
      xhr.addEventListener("load", () => {
        loadCalls += 1;
      });
      xhr.addEventListener("loadend", () =>
        resolve({ abortCalls, loadCalls, status: xhr.status }),
      );
      xhr.open("GET", "/__tracera_test_delay/slow");
      xhr.send();
      xhr.abort();
    });
    const timedOut = await new Promise<Record<string, unknown>>((resolve) => {
      const xhr = new XMLHttpRequest();
      let timeoutCalls = 0;
      let loadCalls = 0;
      xhr.addEventListener("timeout", () => {
        timeoutCalls += 1;
      });
      xhr.addEventListener("load", () => {
        loadCalls += 1;
      });
      xhr.addEventListener("loadend", () =>
        resolve({ timeoutCalls, loadCalls, status: xhr.status }),
      );
      xhr.open("GET", "/__tracera_test_delay/timeout");
      xhr.timeout = 20;
      xhr.send();
    });
    await client.destroy();
    return { completed, aborted, timedOut };
  });
  expect(result.completed).toEqual({
    propertyCalls: 1,
    listenerCalls: 1,
    propertyThis: true,
    status: 201,
    text: "host-xhr",
  });
  expect(result.aborted).toEqual({ abortCalls: 1, loadCalls: 0, status: 0 });
  expect(result.timedOut).toEqual({ timeoutCalls: 1, loadCalls: 0, status: 0 });
});

test("leaves Axios response, rejection, config, and interceptor identities untouched", async ({
  page,
}) => {
  await page.route("https://business.example/axios-ok", (route) =>
    route.fulfill({
      status: 201,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ ok: true }),
    }),
  );
  await page.route("https://business.example/axios-fail", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ ok: false }),
    }),
  );
  const result = await page.evaluate(async () => {
    const api = (
      globalThis as unknown as {
        Tracera: { createTracera: (options: unknown) => any };
        axios: any;
      }
    );
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    const axios = api.axios.create();
    let observedResponse: unknown;
    let observedError: unknown;
    axios.interceptors.response.use(
      (response: unknown) => {
        observedResponse = response;
        return response;
      },
      (error: unknown) => {
        observedError = error;
        return Promise.reject(error);
      },
    );
    const client = api.Tracera.createTracera({
      serverUrl: "https://collector.example/api",
      accessKey: "public-browser-key",
      integrations: {
        pageView: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
    });
    const response = await axios.get("https://business.example/axios-ok", {
      headers: { "x-business-header": "preserved" },
    });
    let failure: any;
    try {
      await axios.get("https://business.example/axios-fail");
    } catch (error) {
      failure = error;
    }
    await client.destroy();
    return {
      responseIdentity: observedResponse === response,
      responseStatus: response.status,
      responseBody: response.data,
      requestHeader: response.config.headers.get("x-business-header"),
      errorIdentity: observedError === failure,
      errorStatus: failure.response?.status,
      errorConfigIdentity: observedError === failure && failure.config === (observedError as any).config,
      openRestored: XMLHttpRequest.prototype.open === originalOpen,
      sendRestored: XMLHttpRequest.prototype.send === originalSend,
    };
  });
  expect(result).toEqual({
    responseIdentity: true,
    responseStatus: 201,
    responseBody: { ok: true },
    requestHeader: "preserved",
    errorIdentity: true,
    errorStatus: 503,
    errorConfigIdentity: true,
    openRestored: true,
    sendRestored: true,
  });
});

test("preserves handled and unhandled fetch rejection behavior", async ({
  page,
}) => {
  await page.route("**/fetch-reject*", (route) =>
    route.abort("connectionfailed"),
  );
  const result = await page.evaluate(async () => {
    const api = globalThis as unknown as {
      Tracera: { createTracera: (options: unknown) => any };
    };
    const client = api.Tracera.createTracera({
      serverUrl: "https://collector.example/api",
      accessKey: "public-browser-key",
      integrations: {
        pageView: false,
        errors: false,
        performance: false,
        click: false,
        exposure: false,
      },
      batch: { maxEvents: 100, flushIntervalMs: 60_000 },
    });
    let unhandled = 0;
    const onUnhandled = (event: PromiseRejectionEvent) => {
      unhandled += 1;
      event.preventDefault();
    };
    window.addEventListener("unhandledrejection", onUnhandled);
    let handledError: unknown;
    try {
      await fetch("https://business.example/fetch-reject?handled=1");
    } catch (error) {
      handledError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    const afterHandled = unhandled;
    void fetch("https://business.example/fetch-reject?unhandled=1");
    await new Promise((resolve) => setTimeout(resolve, 100));
    window.removeEventListener("unhandledrejection", onUnhandled);
    await client.destroy();
    return {
      handledErrorName:
        handledError instanceof Error ? handledError.name : "unknown",
      afterHandled,
      afterUnhandled: unhandled,
    };
  });
  expect(result).toEqual({
    handledErrorName: "TypeError",
    afterHandled: 0,
    afterUnhandled: 1,
  });
});
