import { describe, expect, it, vi } from "vitest";
import {
  TRACERA_EVENT_NAME,
  TRACERA_EVENT_TYPE,
  TRACERA_BUILT_IN_EVENT_IDENTITIES,
  TRACERA_EVENT_FILTER_IDENTITIES,
  TRACERA_EVENT_CAPABILITY_PROFILES,
  TRACERA_EVENT_CAPABILITY_PROFILE,
  TRACERA_PROTOCOL_LIMITS,
  ProtocolValidationError,
  parseBeaconRequest,
  parseCollectRequest,
  parseCollectRequestForCapabilityProfile,
  parseCollectRequestTolerant,
  parseCollectControlEnvelope,
  parseDebugArtifactManifest,
  parseDurableCollectSuccessEnvelope,
  parseErrorEnvelope,
  parseArtifactUploadTicketRequest,
  parsePageSpyControl,
  parseTrafficAttribution,
  resolveSdkRoutes,
  sanitizeUrl,
  utf8ByteLength,
} from "./index";

const validEvent = () => ({
  eventId: "event-1",
  timestamp: 1_800_000_000_000,
  type: "network",
  name: "http",
  pageUrl: "https://example.test/path",
  viewId: "view-1",
  data: {
    url: "https://api.example.test/users",
    method: "GET",
    status: 200,
    durationMs: 12,
    transportState: "completed",
    outcome: "success",
    outcomeSource: "sdk_default",
  },
});

const validRequest = () => ({
  schemaVersion: 2,
  meta: {
    sentAt: 1_800_000_000_000,
    sdkName: "@tracera/test",
    sdkVersion: "1.0.0",
    runtimePlatform: "web",
    sessionId: "session-1",
    clientId: "client-1",
  },
  events: [validEvent()],
});

describe("platform-neutral protocol v2", () => {
  it("accepts a page identity only together with an observed visit", () => {
    const identity = { key: "order-detail", name: "订单详情" };
    const parse = (event: Record<string, unknown>) => parseCollectRequest({ ...validRequest(), events: [{ ...validEvent(), ...event }] });
    expect(parse({ pageIdentity: identity }).events[0]?.pageIdentity).toEqual(identity);
    expect(parse({ pageUrl: undefined, route: "/orders/2", pageIdentity: { key: "orders" } }).events[0]?.pageIdentity).toEqual({ key: "orders" });
    for (const pageIdentity of [{ name: "no key" }, { key: "" }, { key: "x".repeat(241) }, { key: "orders", name: "x".repeat(121) }, { key: "x", extra: true }]) {
      expect(() => parse({ pageIdentity })).toThrow(ProtocolValidationError);
    }
    expect(() => parse({ pageIdentity: identity, viewId: undefined })).toThrow(ProtocolValidationError);
    expect(() => parse({ pageIdentity: identity, pageUrl: undefined })).toThrow(ProtocolValidationError);
  });

  it("counts UTF-8 bytes without a host TextEncoder dependency", () => {
    expect(utf8ByteLength("Tracera")).toBe(7);
    expect(utf8ByteLength("监控🙂")).toBe(10);
    expect(utf8ByteLength("\ud800")).toBe(3);
  });

  it("resolves and sanitizes SDK URLs when a MiniApp host has no URL global", () => {
    vi.stubGlobal("URL", undefined);
    try {
      expect(resolveSdkRoutes("https://collector.test/deploy/api").collectUrl).toBe(
        "https://collector.test/deploy/api/collect",
      );
      expect(
        sanitizeUrl("../orders?token=secret#fragment", "https://business.test/app/pages/"),
      ).toBeNull();
      expect(
        sanitizeUrl("/orders?token=secret#fragment", "https://business.test/app/pages/"),
      ).toBe("https://business.test/orders");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("exports stable runtime constants for the event discriminants", () => {
    expect(TRACERA_EVENT_TYPE.NETWORK).toBe("network");
    expect(TRACERA_EVENT_NAME.HTTP).toBe("http");
    expect(TRACERA_EVENT_NAME.PAGE_VIEW).toBe("page_view");
    expect(Object.isFrozen(TRACERA_EVENT_TYPE)).toBe(true);
    expect(Object.isFrozen(TRACERA_EVENT_NAME)).toBe(true);
    expect(TRACERA_BUILT_IN_EVENT_IDENTITIES).toContain("view/page_end");
    expect(TRACERA_BUILT_IN_EVENT_IDENTITIES).toContain(
      "performance/web_vital",
    );
    expect(TRACERA_EVENT_FILTER_IDENTITIES).toContain("custom/*");
    expect(TRACERA_EVENT_CAPABILITY_PROFILES.browser).toContain(
      "view/page_view",
    );
    expect(TRACERA_EVENT_CAPABILITY_PROFILES.browser).not.toContain(
      "lifecycle/app_foreground",
    );
  });

  it("accepts only bounded standard traffic attribution dimensions", () => {
    expect(
      parseTrafficAttribution({
        source: "wechat",
        medium: "social",
        campaign: "spring-launch",
        content: "article-a",
        term: "observability",
      }),
    ).toEqual({
      source: "wechat",
      medium: "social",
      campaign: "spring-launch",
      content: "article-a",
      term: "observability",
    });
    expect(
      parseTrafficAttribution({
        source: "  wechat  ",
        medium: " content ",
      }),
    ).toEqual({ source: "wechat", medium: "content" });
    expect(() => parseTrafficAttribution({ medium: "social" })).toThrow(
      ProtocolValidationError,
    );
    expect(() => parseTrafficAttribution({ source: "   " })).toThrow(
      ProtocolValidationError,
    );
    expect(() =>
      parseTrafficAttribution({ source: "a".repeat(121) }),
    ).toThrow(ProtocolValidationError);
    expect(() =>
      parseTrafficAttribution({ source: "wechat", channel: "private" }),
    ).toThrow(ProtocolValidationError);
    expect(() =>
      parseTrafficAttribution({ source: `wechat\n${"a".repeat(120)}` }),
    ).toThrow(ProtocolValidationError);
  });

  it("keeps traffic attribution inside the strict Collect meta contract", () => {
    const candidate = validRequest();
    candidate.meta = {
      ...candidate.meta,
      attribution: { source: "community", campaign: "release" },
    } as typeof candidate.meta;
    expect(parseCollectRequest(candidate).meta.attribution).toEqual({
      source: "community",
      campaign: "release",
    });
  });

  it("narrows the shared wire protocol through producer capability profiles", () => {
    expect(() =>
      parseCollectRequestForCapabilityProfile(
        validRequest(),
        TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      ),
    ).not.toThrow();

    const impossibleBrowserEvent: any = validRequest();
    impossibleBrowserEvent.events = [
      {
        eventId: "event-foreground",
        timestamp: 1_800_000_000_000,
        type: "lifecycle",
        name: "app_foreground",
        data: { reason: "platform" },
      },
    ];
    expect(() =>
      parseCollectRequestForCapabilityProfile(
        impossibleBrowserEvent,
        TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      ),
    ).toThrow(ProtocolValidationError);
    const miniAppEvent: any = {
      ...impossibleBrowserEvent,
      meta: {
        ...impossibleBrowserEvent.meta,
        sdkName: "@tracera/wechat-miniapp",
        runtimePlatform: "wechat_miniapp",
      },
    };
    expect(() =>
      parseCollectRequestForCapabilityProfile(
        miniAppEvent,
        TRACERA_EVENT_CAPABILITY_PROFILE.WECHAT_MINIAPP,
      ),
    ).not.toThrow();

    const wrongRuntime: any = validRequest();
    wrongRuntime.meta.runtimePlatform = "android";
    expect(() =>
      parseCollectRequestForCapabilityProfile(
        wrongRuntime,
        TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      ),
    ).toThrow(ProtocolValidationError);
  });

  it("strictly parses the canonical collect shape", () => {
    const candidate: any = validRequest();
    candidate.meta.collectionPolicy = {
      appliedRevision: 0,
      detailSessionSelected: true,
      detailSessionSampleRate: 1,
      localLocks: 9,
    };
    const parsed = parseCollectRequest(candidate);
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.events[0]?.type).toBe("network");
    expect(parsed.meta.collectionPolicy).toEqual(candidate.meta.collectionPolicy);
  });

  it("parses native lifecycle, build identity and an exact durable batch", () => {
    const candidate: any = validRequest();
    candidate.meta.runtimePlatform = "ios";
    candidate.meta.framework = "swift";
    candidate.meta.build = {
      applicationId: "io.tracera.fixture",
      applicationVersion: "1.0.0",
      buildNumber: "42",
      debugArtifactId: "debug-42",
      nativeArchitecture: "arm64",
      imageIds: ["IMAGE-42"],
    };
    candidate.events = [
      {
        eventId: "event-start",
        timestamp: 1_800_000_000_000,
        type: "lifecycle",
        name: "app_start",
        data: { startKind: "cold" },
      },
      {
        eventId: "event-screen",
        timestamp: 1_800_000_000_010,
        type: "view",
        name: "screen_view",
        viewId: "view-home",
        data: { screenName: "Home" },
      },
    ];
    candidate.delivery = {
      schemaVersion: 1,
      batchId: "batch-42",
      eventIds: ["event-start", "event-screen"],
    };
    const parsed = parseCollectRequest(candidate);
    expect(parsed.meta.build?.applicationId).toBe("io.tracera.fixture");
    expect(parsed.delivery?.eventIds).toEqual(["event-start", "event-screen"]);
    candidate.delivery.eventIds.reverse();
    expect(() => parseCollectRequest(candidate)).toThrow(ProtocolValidationError);
  });

  it("requires native failure bounds and technical build identity", () => {
    const candidate: any = validRequest();
    candidate.meta.runtimePlatform = "android";
    candidate.events = [
      {
        eventId: "event-anr",
        timestamp: 1_800_000_000_000,
        type: "error",
        name: "anr",
        data: {
          severity: "error",
          errorName: "ANR",
          message: "main thread unresponsive",
          mechanism: "watchdog",
          crashedThreadId: "main",
          threads: [{ id: "main", crashed: true, stack: "frame" }],
        },
      },
    ];
    expect(() => parseCollectRequest(candidate)).toThrow(ProtocolValidationError);
    candidate.meta.build = {
      applicationId: "io.tracera.fixture",
      applicationVersion: "1",
      buildNumber: "1",
    };
    expect(parseCollectRequest(candidate).events[0]?.name).toBe("anr");
    candidate.events[0].data.threads = Array.from({ length: 33 }, (_, index) => ({
      id: `thread-${index}`,
      stack: "frame",
    }));
    expect(() => parseCollectRequest(candidate)).toThrow(ProtocolValidationError);
  });

  it("accepts only a matching partial durable receipt", () => {
    const response = {
      success: true,
      message: "",
      code: "SUCCESS",
      result: {
        schemaVersion: 2,
        collectionPolicy: {
          schemaVersion: 2,
          revision: 1,
          expiresAt: 1_800_003_600_000,
          basePerformanceEnabled: true,
          networkEnabled: true,
          errorEnabled: true,
          behaviorCustomEnabled: true,
          detailSessionSampleRate: 0,
          ignoredPageUrlPrefixes: [],
          ignoredHttpUrlPrefixes: [],
        },
        pluginControls: {},
        deliveryReceipt: {
          schemaVersion: 1,
          batchId: "batch-1",
          acceptedEventIds: ["event-1"],
        },
      },
      timestamp: 1_800_000_000_100,
      requestId: "request-1",
    };
    expect(
      parseDurableCollectSuccessEnvelope(
        response,
        "batch-1",
        ["event-1", "event-2"],
      ).result.deliveryReceipt.acceptedEventIds,
    ).toEqual(["event-1"]);
    response.result.deliveryReceipt.acceptedEventIds = ["foreign-event"];
    expect(() =>
      parseDurableCollectSuccessEnvelope(response, "batch-1", ["event-1"]),
    ).toThrow(ProtocolValidationError);
  });

  it("strictly parses debug artifact ticket and manifest identities", () => {
    const ticket = parseArtifactUploadTicketRequest({
      schemaVersion: 2,
      artifactId: "artifact-42",
      artifactType: "dsym",
      debugArtifactId: "debug-42",
      applicationId: "io.tracera.fixture",
      applicationVersion: "1.0.0",
      buildNumber: "42",
      contentType: "application/zip",
      sizeBytes: 1024,
      sha256: "a".repeat(64),
    });
    expect(ticket.artifactType).toBe("dsym");
    const manifest = parseDebugArtifactManifest({
      schemaVersion: 2,
      artifactType: "dsym",
      debugArtifactId: "debug-42",
      applicationId: "io.tracera.fixture",
      applicationVersion: "1.0.0",
      buildNumber: "42",
      files: [
        { path: "Fixture.app.dSYM/Contents/Resources/DWARF/Fixture", sizeBytes: 32, sha256: "b".repeat(64) },
      ],
    });
    expect(manifest.files[0]?.path).toContain("Fixture.app.dSYM");
    expect(() =>
      parseDebugArtifactManifest({
        ...manifest,
        files: [{ ...manifest.files[0], path: "/private/secret" }],
      }),
    ).toThrow(ProtocolValidationError);
  });

  it("accepts only completed navigation performance facts", () => {
    const candidate: any = validRequest();
    candidate.events[0] = {
      ...validEvent(),
      type: "performance",
      name: "navigation",
      data: {
        durationMs: 1_240,
        domParseMs: 300,
      },
    };
    expect(parseCollectRequest(candidate).events[0]?.data).toMatchObject({
      durationMs: 1_240,
      domParseMs: 300,
    });

    candidate.events[0].data.durationMs = 0;
    expect(() => parseCollectRequest(candidate)).toThrow(
      ProtocolValidationError,
    );
    candidate.events[0].data.durationMs = 1_240;
    candidate.events[0].data.domParseMs = -1;
    expect(() => parseCollectRequest(candidate)).toThrow(
      ProtocolValidationError,
    );
  });

  it("uses targetPath as the only click target hierarchy field", () => {
    const candidate: any = validRequest();
    candidate.events[0] = {
      ...validEvent(),
      type: "interaction",
      name: "click",
      data: {
        trackingId: "checkout",
        trackingName: "Checkout",
        trackingIdSource: "explicit",
        targetTag: "BUTTON",
        targetPath: "main:nth-of-type(1) > button#checkout",
      },
    };
    expect(parseCollectRequest(candidate).events[0]?.data).toMatchObject({
      targetPath: "main:nth-of-type(1) > button#checkout",
    });
    candidate.events[0].data.xpath = "/html/body/button";
    expect(() => parseCollectRequest(candidate)).toThrow(
      ProtocolValidationError,
    );
  });

  it.each([
    { ...validRequest(), schemaVersion: 3 },
    { ...validRequest(), artifactRefs: [] },
    { ...validRequest(), events: [{ ...validEvent(), subType: "http" }] },
    { ...validRequest(), events: [{ ...validEvent(), detail: {} }] },
    { ...validRequest(), events: [{ ...validEvent(), deviceId: "old" }] },
    {
      ...validRequest(),
      meta: { ...validRequest().meta, serviceVersion: "1.0.0" },
    },
  ])("rejects legacy and unknown fields", (candidate) => {
    expect(() => parseCollectRequest(candidate)).toThrow(ProtocolValidationError);
  });

  it("keeps HTTP outcome separate from status", () => {
    const candidate = validRequest();
    candidate.events[0]!.data.status = 200;
    candidate.events[0]!.data.outcome = "failure";
    const event = parseCollectRequest(candidate).events[0];
    expect(event?.type === "network" && event.name === "http" ? event.data.outcome : null).toBe("failure");
  });

  it("accepts only page_end on the beacon contract", () => {
    const request = validRequest();
    const beacon = {
      schemaVersion: 2,
      accessKey: "public-key",
      meta: request.meta,
      event: {
        ...validEvent(),
        type: "view",
        name: "page_end",
        data: { durationMs: 10, reason: "pagehide" },
      },
    };
    expect(parseBeaconRequest(beacon).event.name).toBe("page_end");
    const customBeacon = { ...beacon, accessKey: undefined, extensions: { token: "custom" } };
    expect(parseBeaconRequest(customBeacon)).toMatchObject({
      extensions: { token: "custom" },
    });
    const tolerantBeacon = {
      ...beacon,
      meta: {
        ...request.meta,
        appVersion: "1.3.0",
        futureOptionalMetaField: "ignored-in-1x",
      },
      futureTopLevelField: "ignored-in-1x",
    };
    expect(parseBeaconRequest(tolerantBeacon).meta.appVersion).toBe("1.3.0");
    expect(() => parseBeaconRequest({ ...beacon, event: validEvent() })).toThrow();
  });

  it("accepts route-only events but rejects invented or absent page view identity", () => {
    const routeOnly: any = validRequest();
    routeOnly.events[0] = {
      ...validEvent(),
      type: "view",
      name: "page_view",
      route: "/orders/42",
      data: { navigationType: "wechat_miniapp" },
    };
    delete routeOnly.events[0].pageUrl;
    expect(parseCollectRequest(routeOnly).events[0]).toMatchObject({
      route: "/orders/42",
    });
    const missing = structuredClone(routeOnly) as any;
    delete missing.events[0].route;
    expect(() => parseCollectRequest(missing)).toThrow(ProtocolValidationError);
  });

  it("accepts at most three bounded error causes", () => {
    const candidate: any = validRequest();
    candidate.events[0] = {
      ...validEvent(),
      type: "error",
      name: "handled",
      data: {
        severity: "error",
        errorName: "RootError",
        message: "root",
        causes: [
          { errorName: "CauseOne", message: "one", stack: "stack" },
          { errorName: "NonErrorThrown", message: "two" },
          { errorName: "CauseThree", message: "three" },
        ],
      },
    };
    const parsed = parseCollectRequest(candidate).events[0] as any;
    expect(parsed.data.causes).toHaveLength(3);
    expect(parsed.data.causes[0]).toMatchObject({ errorName: "CauseOne" });
    candidate.events[0].data.causes.push({ errorName: "Fourth", message: "four" });
    expect(() => parseCollectRequest(candidate)).toThrow(ProtocolValidationError);
  });

  it.each(["handled", "javascript", "unhandled_rejection"] as const)(
    "accepts an atomic browser source location for error/%s",
    (name) => {
      const candidate: any = validRequest();
      candidate.events[0] = {
        ...validEvent(),
        type: "error",
        name,
        data: {
          severity: "error",
          errorName: "Error",
          message: "boom",
          stack: "Error: boom",
          sourceUrl: "https://example.test/assets/app.js",
          line: 12,
          column: 4,
        },
      };
      expect(parseCollectRequest(candidate).events[0]?.data).toMatchObject({
        sourceUrl: "https://example.test/assets/app.js",
        line: 12,
        column: 4,
      });
    },
  );

  it("rejects partial or invented error source positions", () => {
    const candidate: any = validRequest();
    candidate.events[0] = {
      ...validEvent(),
      type: "error",
      name: "unhandled_rejection",
      data: {
        severity: "error",
        errorName: "Error",
        message: "boom",
        sourceUrl: "https://example.test/assets/app.js",
        line: 12,
      },
    };
    expect(() => parseCollectRequest(candidate)).toThrow(
      ProtocolValidationError,
    );
    candidate.events[0].data.column = 0;
    candidate.events[0].data.line = 0;
    expect(() => parseCollectRequest(candidate)).toThrow(
      ProtocolValidationError,
    );
  });

  it("parses optional plugin control without an ACK", () => {
    const parsed = parseCollectControlEnvelope({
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
        pluginControls: { valid: { state: "ready" }, Broken: { state: "bad" } },
      },
      timestamp: 1_800_000_000_000,
      requestId: "request-1",
    }, "request-1", ["valid", "Broken"]);
    expect(parsed.pluginControls).toEqual({ valid: { state: "ready" } });
    expect(parsed.invalidPluginControls).toEqual(["Broken"]);
  });

  it("keeps the receipt when policy, controls, or the request ID are unusable", () => {
    const response = (result: object) => ({
      success: true,
      message: "",
      code: "SUCCESS",
      result: {
        schemaVersion: 2,
        deliveryReceipt: {
          schemaVersion: 1,
          batchId: "batch-1",
          acceptedEventIds: ["event-1"],
        },
        ...result,
      },
      timestamp: 1_800_000_000_000,
      requestId: "request-1",
    });
    for (const [result, requestId] of [
      [{ pluginControls: {} }, "request-1"],
      [{ collectionPolicy: { schemaVersion: 2, revision: 0 }, pluginControls: "bad" }, "request-1"],
      [{ pluginControls: {} }, "rewritten-by-gateway"],
    ] as const) {
      const parsed = parseCollectControlEnvelope(response(result), requestId);
      expect(parsed.collectionPolicy).toBeNull();
      expect(parsed.deliveryReceipt?.acceptedEventIds).toEqual(["event-1"]);
      expect(
        parseDurableCollectSuccessEnvelope(response(result), "batch-1", ["event-1"], requestId)
          .result.deliveryReceipt.acceptedEventIds,
      ).toEqual(["event-1"]);
    }
  });

  it("does not parse controls for plugins that did not subscribe", () => {
    const parsed = parseCollectControlEnvelope({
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
          uninstalled: "invalid",
        },
      },
      timestamp: 1_800_000_000_000,
      requestId: "request-1",
    }, "request-1", ["installed"]);

    expect(parsed.pluginControls).toEqual({ installed: { state: "ready" } });
    expect(parsed.invalidPluginControls).toEqual([]);
  });

  it("derives every route from one canonical /api base", () => {
    const routes = resolveSdkRoutes("https://host.test/product/api");
    expect(routes.collectUrl).toBe("https://host.test/product/api/collect");
    expect(routes.beaconUrl).toBe("https://host.test/product/api/collect/beacon");
    expect(routes.pageSpyClientUrl).toBe("https://host.test/product/tracera/pagespy-client/");
  });

  it("strictly parses PageSpy summaries and one-time ticket controls", () => {
    expect(parsePageSpyControl({ schemaVersion: 2, state: "idle" }).state).toBe("idle");
    expect(() => parsePageSpyControl({ schemaVersion: 2, state: "ready", roomAddress: "room" })).toThrow();
  });

  it("enforces property-style JSON and event boundaries", () => {
    for (const depth of [0, 1, TRACERA_PROTOCOL_LIMITS.jsonDepth - 1]) {
      let value: unknown = "leaf";
      for (let index = 0; index < depth; index += 1) value = { child: value };
      const candidate: any = validRequest();
      candidate.events[0]!.type = "custom";
      candidate.events[0]!.name = `depth_${depth}`;
      candidate.events[0]!.data = { value };
      expect(parseCollectRequest(candidate).events).toHaveLength(1);
    }

    let tooDeep: unknown = "leaf";
    for (let index = 0; index < TRACERA_PROTOCOL_LIMITS.jsonDepth; index += 1) {
      tooDeep = { child: tooDeep };
    }
    const overDepth: any = validRequest();
    overDepth.events[0]!.type = "custom";
    overDepth.events[0]!.name = "over_depth";
    overDepth.events[0]!.data = { value: tooDeep };
    expect(() => parseCollectRequest(overDepth)).toThrow(ProtocolValidationError);

    const oversized: any = validRequest();
    oversized.events[0]!.type = "custom";
    oversized.events[0]!.name = "oversized";
    oversized.events[0]!.data = { text: "x".repeat(TRACERA_PROTOCOL_LIMITS.jsonStringCharacters + 1) };
    expect(() => parseCollectRequest(oversized)).toThrow(ProtocolValidationError);

    const tooManyKeys: any = validRequest();
    tooManyKeys.events[0]!.type = "custom";
    tooManyKeys.events[0]!.name = "too_many_keys";
    tooManyKeys.events[0]!.data = Object.fromEntries(
      Array.from({ length: TRACERA_PROTOCOL_LIMITS.jsonKeys + 1 }, (_, i) => [
        `k${i}`,
        i,
      ]),
    );
    expect(() => parseCollectRequest(tooManyKeys)).toThrow(ProtocolValidationError);
    expect(parseCollectRequestTolerant(tooManyKeys).rejectedInvalidEvents).toHaveLength(1);
  });

  it("accepts structured error events with full breadcrumbs, stack frames and >4KB stack in strict and tolerant parsers", () => {
    const breadcrumbs = Array.from({ length: 30 }, (_, index) => ({
      timestamp: 1_800_000_000_000 + index,
      category: "http",
      level: index % 3 === 0 ? "error" : "info",
      message: `GET https://api.example.test/items/${index} -> 200 (18ms)`,
      data: {
        method: "GET",
        status: 200,
        durationMs: 18,
        outcome: "success",
      },
    }));
    const frames = Array.from({ length: 20 }, (_, index) => ({
      file: `https://example.test/assets/chunk-${index}.js`,
      bundlePath: `assets/chunk-${index}.js`,
      functionName: `handleStep${index}`,
      line: 10 + index,
      column: 4,
    }));
    const longStack = `Error: checkout failed\n${Array.from({ length: 120 }, (_, index) => `    at fn${index} (https://example.test/assets/app-bundle-chunk-${index}.js:${index + 1}:12)`).join("\n")}`;
    expect(longStack.length).toBeGreaterThan(TRACERA_PROTOCOL_LIMITS.jsonStringCharacters);

    const candidate: any = validRequest();
    candidate.events[0] = {
      ...validEvent(),
      type: "error",
      name: "handled",
      data: {
        severity: "error",
        errorName: "Error",
        message: "checkout failed",
        stack: longStack,
        sourceUrl: "https://example.test/assets/chunk-0.js",
        line: 10,
        column: 4,
        frames,
        breadcrumbs,
      },
    };

    const strictParsed = parseCollectRequest(candidate);
    expect(strictParsed.events).toHaveLength(1);
    expect((strictParsed.events[0]!.data as { breadcrumbs?: unknown[] }).breadcrumbs).toHaveLength(30);
    expect((strictParsed.events[0]!.data as { frames?: unknown[] }).frames).toHaveLength(20);

    const tolerantParsed = parseCollectRequestTolerant(candidate);
    expect(tolerantParsed.rejectedInvalidEvents).toEqual([]);
    expect(tolerantParsed.events).toHaveLength(1);
    expect((tolerantParsed.events[0]!.data as { breadcrumbs?: unknown[] }).breadcrumbs).toHaveLength(30);
  });

  it("rejects duplicate IDs, empty reports, invalid plugin maps and unsafe URLs", () => {
    const duplicate = validRequest();
    duplicate.events.push({ ...validEvent() });
    expect(() => parseCollectRequest(duplicate)).toThrow(ProtocolValidationError);
    expect(() => parseCollectRequest({ ...validRequest(), events: [] })).toThrow(ProtocolValidationError);
    expect(() => parseCollectRequest({
      ...validRequest(),
      events: [],
      pluginSignals: { Broken_Name: {} },
    })).toThrow(ProtocolValidationError);
    const unsafe = validRequest();
    unsafe.events[0]!.pageUrl = "https://user:secret@example.test/path?token=secret";
    expect(() => parseCollectRequest(unsafe)).toThrow(ProtocolValidationError);
  });

  it("enforces the only two public extension layers and error-only attachments", () => {
    const attributes = validRequest();
    (attributes.events[0]! as typeof attributes.events[number] & {
      attributes: Record<string, string>;
    }).attributes = {
      first: "x".repeat(4_000),
      second: "x".repeat(4_000),
      third: "x".repeat(400),
    };
    expect(() => parseCollectRequest(attributes)).toThrow(
      ProtocolValidationError,
    );

    const extensions = validRequest();
    (extensions as typeof extensions & {
      extensions: Record<string, string>;
    }).extensions = {
      first: "x".repeat(4_000),
      second: "x".repeat(4_000),
      third: "x".repeat(4_000),
      fourth: "x".repeat(4_000),
      fifth: "x".repeat(800),
    };
    expect(() => parseCollectRequest(extensions)).toThrow(
      ProtocolValidationError,
    );

    const attachment = validRequest();
    (attachment.events[0]! as typeof attachment.events[number] & {
      attachments: Array<{ type: string; artifactId: string }>;
    }).attachments = [
      { type: "record_screen", artifactId: "artifact-1" },
    ];
    expect(() => parseCollectRequest(attachment)).toThrow(
      ProtocolValidationError,
    );
  });

  it("accepts a bounded plugin-only discovery request and rejects oversized control", () => {
    expect(
      parseCollectRequest({
        ...validRequest(),
        events: [],
        pluginSignals: {
          "page-spy": { schemaVersion: 2, action: "presence" },
        },
      }).pluginSignals,
    ).toEqual({
      "page-spy": { schemaVersion: 2, action: "presence" },
    });
    expect(() =>
      parseCollectControlEnvelope({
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
          pluginControls: Object.fromEntries(
            Array.from({ length: 17 }, (_, i) => [
              `p${i}`,
              { payload: "x".repeat(4_000) },
            ]),
          ),
        },
        timestamp: 1_800_000_000_000,
        requestId: "request-1",
      }),
    ).toThrow(ProtocolValidationError);
  });

  it("applies identical structured event.data nesting depth between strict and tolerant parsers", () => {
    // event.data (0) -> breadcrumbs (1) -> [0] (2) -> data (3) -> l1 (4) -> l2 (5) -> l3 (6) -> l4 (7) -> leaf (8)
    // In tolerant mode rawEvent wraps event.data (+1), reaching envelope depth 9 for the exact same valid event.
    const depth8Data = {
      severity: "error",
      errorName: "Error",
      message: "deep breadcrumb payload",
      breadcrumbs: [
        {
          timestamp: 1_800_000_000_000,
          category: "custom",
          message: "nested context",
          data: { l1: { l2: { l3: { l4: { leaf: "ok" } } } } },
        },
      ],
    };
    const depth9Data = {
      severity: "error",
      errorName: "Error",
      message: "too deep breadcrumb payload",
      breadcrumbs: [
        {
          timestamp: 1_800_000_000_000,
          category: "custom",
          message: "too deep context",
          data: { l1: { l2: { l3: { l4: { l5: { leaf: "no" } } } } } },
        },
      ],
    };

    const okReq = {
      ...validRequest(),
      events: [
        {
          ...validEvent(),
          eventId: "depth-8-error",
          type: "error",
          name: "handled",
          data: depth8Data,
        },
      ],
    };
    expect(parseCollectRequest(okReq).events).toHaveLength(1);
    const tolerantOk = parseCollectRequestTolerant(okReq);
    expect(tolerantOk.events).toHaveLength(1);
    expect(tolerantOk.rejectedInvalidEvents).toHaveLength(0);

    const tooDeepReq = {
      ...validRequest(),
      events: [
        {
          ...validEvent(),
          eventId: "depth-9-error",
          type: "error",
          name: "handled",
          data: depth9Data,
        },
      ],
    };
    expect(() => parseCollectRequest(tooDeepReq)).toThrow(ProtocolValidationError);
    const tolerantBad = parseCollectRequestTolerant(tooDeepReq);
    expect(tolerantBad.events).toHaveLength(0);
    expect(tolerantBad.rejectedInvalidEvents).toHaveLength(1);
  });

  it("normalizes serverUrl with or without /api and accepts non-HTTP page prefixes in policy", () => {
    expect(resolveSdkRoutes("https://tracera.example.com").serverUrl).toBe(
      "https://tracera.example.com/api",
    );
    expect(resolveSdkRoutes("https://tracera.example.com/").serverUrl).toBe(
      "https://tracera.example.com/api",
    );
    expect(resolveSdkRoutes("https://tracera.example.com/base/").serverUrl).toBe(
      "https://tracera.example.com/base/api",
    );
    expect(resolveSdkRoutes("https://tracera.example.com/base/api/").serverUrl).toBe(
      "https://tracera.example.com/base/api",
    );
    expect(() => resolveSdkRoutes("https://tracera.example.com/?a=1")).toThrow();
    expect(() => resolveSdkRoutes("ftp://tracera.example.com/api")).toThrow();

    const control = parseCollectControlEnvelope({
      success: true,
      code: "SUCCESS",
      message: "",
      timestamp: 1_800_000_000_000,
      requestId: "req-policy-non-http",
      result: {
        schemaVersion: 2,
        collectionPolicy: {
          schemaVersion: 2,
          revision: 1,
          expiresAt: 1_800_003_600_000,
          basePerformanceEnabled: true,
          networkEnabled: true,
          errorEnabled: true,
          behaviorCustomEnabled: true,
          detailSessionSampleRate: 1,
          ignoredPageUrlPrefixes: ["/pages/debug", "DebugViewController", "https://app.test/internal"],
          ignoredHttpUrlPrefixes: ["https://api.test/health"],
        },
        pluginControls: {},
      },
    });
    expect(control.collectionPolicy?.ignoredPageUrlPrefixes).toEqual([
      "/pages/debug",
      "DebugViewController",
      "https://app.test/internal",
    ]);
  });

  it("answers hostile structures with a protocol error or a safe value", () => {
    const request = (data: unknown, pageUrl = "https://example.test/path") => ({
      ...validRequest(),
      events: [{ ...validEvent(), type: "custom", name: "checkout", pageUrl, data }],
    });
    let deep: unknown = 1;
    for (let index = 0; index < 100_000; index += 1) deep = [deep];
    for (const parse of [parseCollectRequest, parseCollectRequestTolerant, parseBeaconRequest]) {
      expect(() => parse(request({ deep }))).toThrow(ProtocolValidationError);
      expect(() => parse(undefined)).toThrow(ProtocolValidationError);
    }

    const parsed = parseCollectRequest(request(JSON.parse('{"nested":{"__proto__":{"admin":true}}}')));
    const nested = (parsed.events[0]!.data as { nested: Record<string, unknown> }).nested;
    expect(Object.getPrototypeOf(nested)).toBe(Object.prototype);
    expect(nested.admin).toBeUndefined();
    expect(Object.keys(nested)).toEqual(["__proto__"]);

    // 1,000 characters on input, 9,000 after percent-encoding.
    expect(() => parseCollectRequest(request({}, `https://example.test/${"页".repeat(1_000)}`))).toThrow(
      ProtocolValidationError,
    );
    const encoded = parseCollectRequest(request({}, `https://example.test/${"页".repeat(200)}`));
    expect(parseCollectRequest(JSON.parse(JSON.stringify(encoded)))).toEqual(encoded);
  });

  it("parses error envelopes with optional validation issues", () => {
    const plain = parseErrorEnvelope({
      success: false,
      message: "Bad request",
      code: "INVALID_REQUEST",
      result: null,
      timestamp: 1_800_000_000_000,
      requestId: "req-err-1",
    });
    expect(plain.code).toBe("INVALID_REQUEST");
    expect(plain.issues).toBeUndefined();

    const withIssues = parseErrorEnvelope({
      success: false,
      message: "Validation failed",
      code: "INVALID_EVENT_PAYLOAD",
      result: null,
      timestamp: 1_800_000_000_000,
      requestId: "req-err-2",
      issues: [{ field: "$body.events[0]", message: "invalid field" }],
    });
    expect(withIssues.issues).toEqual([
      { field: "$body.events[0]", message: "invalid field" },
    ]);
  });
});
