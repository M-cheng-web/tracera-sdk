// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { PerformanceCollector } from "./performance";
import type { RuntimeContextSnapshot } from "@tracera/internal-core";

type PerformanceEmit = ConstructorParameters<
  typeof PerformanceCollector
>[0]["emit"];

function navigationEntry(
  overrides: Partial<PerformanceNavigationTiming> = {},
): PerformanceNavigationTiming {
  return {
    duration: 1_240,
    startTime: 0,
    responseStart: 80,
    responseEnd: 120,
    domInteractive: 420,
    loadEventEnd: 1_240,
    ...overrides,
  } as PerformanceNavigationTiming;
}

function createCollector(input: {
  entry: PerformanceNavigationTiming;
  emit: PerformanceEmit;
}) {
  vi.spyOn(performance, "getEntriesByType").mockReturnValue([input.entry]);
  const context: RuntimeContextSnapshot = Object.freeze({
    revision: 0,
    meta: Object.freeze({
      sdkName: "@tracera/test",
      sdkVersion: "test",
      runtimePlatform: "web",
      sessionId: "session-test",
      clientId: "client-test",
    }),
    viewId: "view-test",
    pageUrl: "https://example.test/start",
  });
  return new PerformanceCollector({
    config: { navigation: true, resource: false, webVitals: false },
    emit: input.emit,
    isInternalUrl: () => false,
    documentContext: () => context,
    contextAt: () => context,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("PerformanceCollector navigation lifecycle", () => {
  it("waits until the load lifecycle is complete before emitting navigation", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    const emit = vi.fn<PerformanceEmit>();
    const entry = navigationEntry({ duration: 0, loadEventEnd: 0 });
    const stop = createCollector({ entry, emit }).start();

    vi.runOnlyPendingTimers();
    expect(emit).not.toHaveBeenCalled();

    Object.assign(entry, { duration: 1_240, loadEventEnd: 1_240 });
    window.dispatchEvent(new Event("load"));
    vi.runOnlyPendingTimers();

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "performance",
        name: "navigation",
        data: {
          durationMs: 1_240,
          domParseMs: 300,
        },
      }),
      expect.objectContaining({ viewId: "view-test" }),
      false,
    );
    stop();
  });

  it("does not emit an incomplete navigation entry after load", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    const emit = vi.fn<PerformanceEmit>();
    const stop = createCollector({
      entry: navigationEntry({ duration: 0, loadEventEnd: 0 }),
      emit,
    }).start();

    vi.runAllTimers();

    expect(emit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it("retries briefly while the browser finalizes navigation timing", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    const emit = vi.fn<PerformanceEmit>();
    const entry = navigationEntry({ duration: 0, loadEventEnd: 0 });
    const stop = createCollector({ entry, emit }).start();

    vi.advanceTimersByTime(0);
    expect(emit).not.toHaveBeenCalled();

    Object.assign(entry, { duration: 1_240, loadEventEnd: 1_240 });
    vi.advanceTimersByTime(25);

    expect(emit).toHaveBeenCalledTimes(1);
    stop();
  });

  it("normalizes a negative WebKit DOM parse phase to zero", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    const emit = vi.fn<PerformanceEmit>();
    const stop = createCollector({
      entry: navigationEntry({ responseEnd: 120, domInteractive: 110 }),
      emit,
    }).start();

    vi.runOnlyPendingTimers();

    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      data: { domParseMs: 0 },
    });
    stop();
  });

  it("cancels deferred navigation collection when the collector stops", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    const emit = vi.fn<PerformanceEmit>();
    const stop = createCollector({
      entry: navigationEntry(),
      emit,
    }).start();

    stop();
    window.dispatchEvent(new Event("load"));
    vi.runOnlyPendingTimers();

    expect(emit).not.toHaveBeenCalled();
  });

  it("keeps the document navigation page identity stable until emission", () => {
    vi.useFakeTimers();
    vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    const emit = vi.fn<PerformanceEmit>();
    const stop = createCollector({
      entry: navigationEntry(),
      emit,
    }).start();

    history.pushState({}, "", "/next-route");
    window.dispatchEvent(new Event("load"));
    vi.runOnlyPendingTimers();

    expect(emit.mock.calls[0]?.[1]).toMatchObject({
      pageUrl: "https://example.test/start",
    });
    stop();
  });
});
