import { describe, expect, it, vi } from "vitest";
import {
  DiagnosticRegistry,
  SegmentedEventQueue,
  TelemetryPipeline,
  applyBeforeEvent,
  getTraceraEventLabelZhCn,
  normalizeErrorValue,
  resolveCheckRequestClassification,
  resolveDefaultHttpClassification,
  resolveFinalRequestHeaders,
  safeAsync,
  sendCollect,
  withTimeout,
} from "./index";
import {
  TRACERA_EVENT_CAPABILITY_PROFILE,
  type CollectRequestV2,
  type CustomCollectEventV2,
} from "@tracera/protocol";

const request = (): CollectRequestV2 => ({
  schemaVersion: 2,
  meta: {
    sentAt: 1_800_000_000_000,
    sdkName: "@tracera/test",
    sdkVersion: "1.0.0",
    runtimePlatform: "web",
    sessionId: "session-1",
    clientId: "client-1",
  },
  events: [
    {
      eventId: "event-1",
      timestamp: 1_800_000_000_000,
      type: "custom",
      name: "checkout",
      pageUrl: "https://example.test/",
      viewId: "view-1",
      data: {},
    },
  ],
});

const context = {
  revision: 0,
  meta: {
    sdkName: "@tracera/test",
    sdkVersion: "1.0.0",
    runtimePlatform: "web" as const,
    sessionId: "session-1",
    clientId: "client-1",
  },
  viewId: "view-1",
  pageUrl: "https://example.test/",
};

describe("bounded core", () => {
  it("keeps scheduling and timeout isolation in runtimes without browser globals", async () => {
    vi.stubGlobal("AbortController", undefined);
    vi.stubGlobal("queueMicrotask", undefined);
    try {
      let observedSignal: AbortSignal | undefined;
      await expect(
        withTimeout(
          async (signal) => {
            observedSignal = signal;
            await new Promise(() => undefined);
          },
          1,
        ),
      ).rejects.toThrow("SDK_OPERATION_TIMEOUT");
      expect(observedSignal?.aborted).toBe(true);

      const observed: string[] = [];
      safeAsync(() => {
        observed.push("scheduled");
      });
      await Promise.resolve();
      expect(observed).toEqual(["scheduled"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("isolates synchronous and asynchronous observer failures", async () => {
    safeAsync(() => {
      throw new Error("synchronous observer failure");
    });
    safeAsync(async () => {
      throw new Error("asynchronous observer failure");
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("performs exactly one transport attempt and ignores response semantics", async () => {
    const transport = vi.fn(async () => ({}));
    await expect(sendCollect({ request: request(), transport })).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("notifies the final request exactly once at the transport-attempt boundary", async () => {
    const transport = vi.fn(async () => ({}));
    const onReport = vi.fn();
    await sendCollect({
      request: request(),
      transport,
      onReport,
    });
    expect(onReport).toHaveBeenCalledTimes(1);
    expect(onReport.mock.calls[0]?.[0]).toEqual(request());
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("swallows a failed transport without retrying or escaping to the host", async () => {
    const transport = vi.fn(async () => {
      throw new Error("network unavailable");
    });
    await expect(sendCollect({ request: request(), transport })).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("parses and delivers controls only for subscribed plugins", async () => {
    const onPluginControl = vi.fn();
    const onInvalidPluginControl = vi.fn();
    await sendCollect({
      request: request(),
      transport: vi.fn(async () => ({
        body: {
          success: true,
          message: "",
          code: "SUCCESS",
          result: {
            schemaVersion: 2,
            collectionPolicy: {
              schemaVersion: 2,
              revision: 1,
              expiresAt: 1_800_000_060_000,
              basePerformanceEnabled: true,
              networkEnabled: true,
              errorEnabled: true,
              behaviorCustomEnabled: true,
              detailSessionSampleRate: 1,
              ignoredPageUrlPrefixes: [],
              ignoredHttpUrlPrefixes: [],
            },
            pluginControls: {
              installed: { state: "ready" },
              broken: "invalid",
              uninstalled: "invalid",
            },
          },
          timestamp: 1_800_000_000_000,
          requestId: "request-1",
        },
        requestId: "request-1",
      })),
      readControl: true,
      pluginControlNames: ["installed", "broken"],
      onPluginControl,
      onInvalidPluginControl,
    });

    expect(onPluginControl).toHaveBeenCalledOnce();
    expect(onPluginControl).toHaveBeenCalledWith("installed", {
      state: "ready",
    });
    expect(onInvalidPluginControl.mock.calls).toEqual([["broken"]]);
  });

  it("rejects an invalid final envelope before transport", async () => {
    const transport = vi.fn();
    await sendCollect({
      request: {
        ...request(),
        meta: { ...request().meta, sessionId: "" },
      },
      transport,
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it("exposes stable zh-CN labels with family fallbacks", () => {
    expect(
      getTraceraEventLabelZhCn({ type: "error", name: "resource" }),
    ).toBe("资源加载错误");
    expect(
      getTraceraEventLabelZhCn({ type: "performance", name: "resource" }),
    ).toBe("资源性能");
    expect(
      getTraceraEventLabelZhCn({
        type: "performance",
        name: "custom_metric",
      }),
    ).toBe("自定义指标");
    expect(
      getTraceraEventLabelZhCn({ type: "performance", name: "web_vital" }),
    ).toBe("网页核心体验指标");
    expect(
      getTraceraEventLabelZhCn({ type: "custom", name: "checkout" }),
    ).toBe("自定义事件");
  });

  it("protects the view identity when a user transforms event data", () => {
    const source = { ...request().events[0], pageIdentity: { key: "orders", name: "订单" } };
    for (const replacement of [undefined, { key: "another" }, { key: "orders", name: "改名" }]) {
      expect(applyBeforeEvent(source, event => {
        const { pageIdentity: _identity, ...rest } = event;
        return replacement ? { ...rest, pageIdentity: replacement } : rest;
      }).result).toEqual({ status: "dropped", reason: "hook_failed" });
    }
    expect(applyBeforeEvent(source, event => ({ ...event, pageIdentity: { ...source.pageIdentity } })).event?.pageIdentity).toEqual(source.pageIdentity);
  });

  it("treats invalid hook output as a hook failure", () => {
    expect(
      applyBeforeEvent(request().events[0], (event) => ({
        ...event,
        eventId: "changed",
      })).result,
    ).toEqual({ status: "dropped", reason: "hook_failed" });
    expect(
      applyBeforeEvent(request().events[0], () => {
        throw new Error("hook failed");
      }).result,
    ).toEqual({ status: "dropped", reason: "hook_failed" });
  });

  it("keeps the queue bounded and evicts the oldest event", () => {
    const queue = new SegmentedEventQueue();
    for (let index = 0; index < 240; index += 1) {
      expect(
        queue.enqueue({
          ...(request().events[0]! as CustomCollectEventV2),
          eventId: `event-${index}`,
          data: { index },
        } as CustomCollectEventV2, context).status,
      ).toBe("accepted");
    }
    expect(queue.size).toBe(200);
    expect(queue.dropped).toBe(40);
    expect(queue.shift()?.event.eventId).toBe("event-40");
  });

  it("returns distinct hook and input failures", () => {
    expect(applyBeforeEvent({ nope: true }).result).toEqual({
      status: "rejected",
      reason: "invalid_input",
    });
    expect(applyBeforeEvent(request().events[0], () => null).result).toEqual({
      status: "dropped",
      reason: "hook_dropped",
    });
  });

  it("accepts non-page facts when a runtime has no page URL or route", () => {
    const pipeline = new TelemetryPipeline({
      capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      context: () => ({
        revision: 0,
        meta: {
          sdkName: "@tracera/test",
          sdkVersion: "1.0.0",
          runtimePlatform: "web",
          sessionId: "session-1",
          clientId: "client-1",
        },
        viewId: "view-1",
      }),
      transport: async () => ({}),
      maxEvents: 10,
    });
    const prepared = pipeline.prepare({
      type: "custom",
      name: "checkout",
      data: {},
    });
    expect(prepared.event).toMatchObject({ type: "custom", name: "checkout" });
    expect(pipeline.enqueuePrepared(prepared)).toMatchObject({
      status: "accepted",
    });
  });

  it("treats the request-header hook result as the complete final header set", () => {
    const resolved = resolveFinalRequestHeaders({
      kind: "collect",
      url: "https://collector.test/api/collect",
      method: "POST",
      defaultHeaders: {
        "content-type": "application/json",
        "x-tracera-access-key": "tracera-key",
      },
      hook({ defaultHeaders }) {
        const headers = { ...defaultHeaders };
        delete headers["x-tracera-access-key"];
        headers.authorization = "Bearer custom-token";
        return headers;
      },
    });
    expect(resolved).toEqual({
      "content-type": "application/json",
      authorization: "Bearer custom-token",
    });
  });

  it("cancels invalid header resolution without restoring default authentication", () => {
    const diagnostics = vi.fn();
    expect(
      resolveFinalRequestHeaders({
        kind: "collect",
        url: "https://collector.test/api/collect",
        method: "POST",
        defaultHeaders: { "x-tracera-access-key": "tracera-key" },
        hook: () => ({ authorization: "bad\r\nheader" }),
        diagnostic: diagnostics,
      }),
    ).toBeNull();
    expect(diagnostics).toHaveBeenCalledOnce();
  });

  it("keeps only a bounded diagnostic summary", () => {
    const registry = new DiagnosticRegistry();
    registry.record("SAME_CODE", "first");
    registry.record("SAME_CODE", "latest");
    for (let index = 0; index < 64; index += 1) {
      registry.record(`CODE_${index}`);
    }
    const snapshot = registry.snapshot();
    expect(snapshot.entries).toHaveLength(64);
    expect(snapshot.entries[0]).toEqual({
      code: "SAME_CODE",
      count: 2,
      lastMessage: "latest",
    });
    expect(snapshot.overflowCount).toBe(1);
  });

  it("preserves real Error causes and never fabricates a stack for non-Errors", () => {
    const deepest = new Error("database");
    const middle = new Error("repository") as Error & { cause?: unknown };
    middle.cause = deepest;
    const root = new Error("checkout") as Error & { cause?: unknown };
    root.cause = middle;
    const normalized = normalizeErrorValue(root);
    expect(normalized).toMatchObject({
      errorName: "Error",
      message: "checkout",
      causes: [
        { errorName: "Error", message: "repository" },
        { errorName: "Error", message: "database" },
      ],
    });
    expect(normalizeErrorValue({ reason: "plain value" })).toEqual({
      errorName: "NonErrorThrown",
      message: '{"reason":"plain value"}',
    });
  });

  it("normalizes request classification once for Browser and WeChat MiniApp", () => {
    const defaults = resolveDefaultHttpClassification({
      status: 503,
      transportState: "completed",
      getResponseHeader: (name) =>
        name === "x-request-id"
          ? " request-1 "
          : name === "traceparent"
            ? "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"
            : null,
    });
    expect(defaults).toEqual({
      outcome: "failure",
      outcomeSource: "sdk_default",
      requestId: "request-1",
      traceId: "0123456789abcdef0123456789abcdef",
    });
    expect(
      resolveCheckRequestClassification(
        {
          outcome: "success",
          message: `  ${"x".repeat(400)}  `,
          requestId: null,
        },
        defaults,
      ),
    ).toEqual({
      outcome: "success",
      outcomeSource: "check_request",
      outcomeMessage: "x".repeat(300),
      traceId: "0123456789abcdef0123456789abcdef",
    });
    expect(() =>
      resolveCheckRequestClassification(
        { outcome: "success", message: "invalid\u0000message" },
        defaults,
      ),
    ).toThrow("CHECK_REQUEST_TEXT_INVALID");
    expect(
      resolveDefaultHttpClassification({
        status: 200,
        transportState: "completed",
        getResponseHeader: () => null,
        getRequestHeader: (name) =>
          name === "x-request-id"
            ? "req-outbound-1"
            : name === "traceparent"
              ? "00-fedcba9876543210fedcba9876543210-00f067aa0ba902b7-01"
              : null,
      }),
    ).toEqual({
      outcome: "success",
      outcomeSource: "sdk_default",
      requestId: "req-outbound-1",
      traceId: "fedcba9876543210fedcba9876543210",
    });
    expect(
      resolveDefaultHttpClassification({
        status: 500,
        transportState: "completed",
        getResponseHeader: (name) =>
          name === "traceresponse"
            ? "00-11111111111111111111111111111111-00f067aa0ba902b7-01"
            : null,
      }),
    ).toMatchObject({
      outcome: "failure",
      traceId: "11111111111111111111111111111111",
    });
  });

  it("never throws while reading hostile Error values", () => {
    const hostile = new Error("hidden");
    for (const key of ["name", "message", "stack", "cause"] as const) {
      Object.defineProperty(hostile, key, {
        configurable: true,
        get() {
          throw new Error(`blocked ${key}`);
        },
      });
    }
    expect(normalizeErrorValue(hostile)).toEqual({
      errorName: "Error",
      message: "[Unreadable error message]",
    });

    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    expect(normalizeErrorValue(revoked.proxy)).toEqual({
      errorName: "NonErrorThrown",
      message: "[Unserializable]",
    });
  });
});
