// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { performance } from "node:perf_hooks";
import { gunzipSync } from "node:zlib";
import type {
  ErrorAttachmentProvider,
  PluginContext,
} from "@tracera/browser/plugin";
import type { CollectEventV2 } from "@tracera/protocol";

let rrwebOptions: Record<string, unknown> | null = null;
let rrwebRecordCount = 0;
const stop = vi.fn();

vi.mock("rrweb", () => ({
  record: (options: Record<string, unknown>) => {
    rrwebRecordCount += 1;
    rrwebOptions = options;
    return stop;
  },
}));

import { recordScreenPlugin } from "./index";

function errorEvent(): CollectEventV2 {
  return {
    eventId: "event-1",
    timestamp: Date.now(),
    type: "error",
    name: "handled",
    pageUrl: "https://example.test/",
    viewId: "view-1",
    data: { severity: "error", errorName: "Error", message: "boom" },
  };
}

function networkEvent(): CollectEventV2 {
  return {
    eventId: "event-http",
    timestamp: Date.now(),
    type: "network",
    name: "http",
    pageUrl: "https://example.test/",
    viewId: "view-1",
    data: {
      url: "https://api.example.test/failure",
      method: "GET",
      status: 500,
      durationMs: 10,
      transportState: "completed",
      outcome: "failure",
      outcomeSource: "sdk_default",
    },
  };
}

function context() {
  let provider: ErrorAttachmentProvider | null = null;
  let collectionState: ReturnType<PluginContext["getCollectionState"]> = {
    pageAllowed: true,
    errorEnabled: true,
    policyRevision: 0,
  };
  let collectionListener:
    | ((state: typeof collectionState) => void)
    | null = null;
  const upload = vi.fn(
    async (
      _content: Uint8Array,
      _contentType?: "application/json" | "application/gzip" | "application/x-ndjson",
    ) => ({
      type: "record_screen" as const,
      artifactId: "artifact-1",
    }),
  );
  const warn = vi.fn();
    let sessionId = "session-1";
    let sessionListener:
      | ((next: ReturnType<PluginContext["getContext"]>) => void)
      | null = null;
    const value: PluginContext = {
      report: () => ({ status: "accepted" }),
      flush: async () => undefined,
      signal: () => ({ status: "accepted" }),
      getContext: () => ({
        clientId: "client-1",
        sessionId,
        viewId: "view-1",
        pageUrl: "https://example.test/",
      }),
      getCollectionState: () => collectionState,
      onCollectionStateChange: (listener) => {
        collectionListener = listener;
        return () => {
          collectionListener = null;
        };
      },
      onViewChange: () => () => undefined,
      onSessionChange: (listener) => {
        sessionListener = listener;
        return () => {
          sessionListener = null;
        };
      },
      onControl: () => () => undefined,
      onDestroy: () => () => undefined,
      artifacts: {
        registerErrorAttachmentProvider(next) {
          provider = next;
          return () => {
            provider = null;
          };
        },
      },
      warn,
    };
    return {
      value,
      upload,
      warn,
      provider: () => provider,
      setCollectionState: (next: Partial<typeof collectionState>) => {
        collectionState = { ...collectionState, ...next };
        collectionListener?.(collectionState);
      },
      switchSessionBeforeNotification: (nextSessionId: string) => {
        sessionId = nextSessionId;
      },
      rotateSession: (nextSessionId: string) => {
        sessionId = nextSessionId;
        sessionListener?.(value.getContext());
      },
      invoke: (event: CollectEventV2) =>
        provider?.({ event, uploadRecordScreen: upload }),
    };
}

beforeEach(() => {
  rrwebOptions = null;
  rrwebRecordCount = 0;
  stop.mockReset();
});

function decodeUploadedArtifact(
  content: Uint8Array,
  contentType?: string,
): unknown {
  const raw =
    contentType === "application/gzip"
      ? new Uint8Array(gunzipSync(content))
      : content;
  return JSON.parse(new TextDecoder().decode(raw)) as unknown;
}

describe("record screen plugin", () => {
  it("starts only after setup with fixed privacy and Canvas-off defaults", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin().setup(harness.value);
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    expect(rrwebOptions).toMatchObject({
      recordCanvas: false,
      maskAllInputs: true,
      maskTextSelector: "[data-tracera-mask]",
      blockSelector: "[data-tracera-block]",
      checkoutEveryNth: 1_000,
      checkoutEveryNms: 25_000,
    });
    expect(typeof harness.provider()).toBe("function");
    cleanup?.();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("strictly honors sampleRate before starting rrweb recording", async () => {
    expect(() => recordScreenPlugin({ sampleRate: -0.1 })).toThrow(TypeError);
    expect(() => recordScreenPlugin({ sampleRate: 1.5 })).toThrow(TypeError);

    const harness = context();
    const cleanup = recordScreenPlugin({ sampleRate: 0 }).setup(harness.value);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(rrwebOptions).toBeNull();
    expect(await harness.invoke(errorEvent())).toBeNull();
    expect(harness.upload).not.toHaveBeenCalled();
    cleanup?.();
  });

  it("gzip-compresses uploads when CompressionStream is available and falls back cleanly when unavailable", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin().setup(harness.value);
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    const emit = rrwebOptions?.emit as (
      value: unknown,
      checkout: boolean,
    ) => void;
    emit(
      { type: 4, timestamp: 1, data: { href: "https://example.test/" } },
      false,
    );
    emit(
      {
        type: 2,
        timestamp: 2,
        data: { node: { type: 0, text: "hello ".repeat(200), childNodes: [] } },
      },
      false,
    );
    await harness.invoke(errorEvent());
    const [compressedBytes, compressedType] = harness.upload.mock.calls[0] ?? [];
    expect(compressedType).toBe("application/gzip");
    expect((compressedBytes as Uint8Array)[0]).toBe(0x1f);
    expect((compressedBytes as Uint8Array)[1]).toBe(0x8b);
    const decoded = decodeUploadedArtifact(
      compressedBytes as Uint8Array,
      compressedType,
    ) as { source: string; data: { scopes: Array<{ eventList: unknown[] }> } };
    expect(decoded.source).toBe("plugin-record-screen");
    expect(decoded.data.scopes[0]?.eventList).toHaveLength(2);

    const originalCompressionStream = globalThis.CompressionStream;
    Object.defineProperty(globalThis, "CompressionStream", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    try {
      await harness.invoke(errorEvent());
      const [fallbackBytes, fallbackType] = harness.upload.mock.calls[1] ?? [];
      expect(fallbackType).toBe("application/json");
      const fallbackDecoded = decodeUploadedArtifact(
        fallbackBytes as Uint8Array,
        fallbackType,
      ) as { source: string };
      expect(fallbackDecoded.source).toBe("plugin-record-screen");
    } finally {
      Object.defineProperty(globalThis, "CompressionStream", {
        configurable: true,
        writable: true,
        value: originalCompressionStream,
      });
    }
    cleanup?.();
  });

  it("does not start on an ignored page and clears recording when collection becomes disabled", async () => {
    const harness = context();
    harness.setCollectionState({ pageAllowed: false });
    const cleanup = recordScreenPlugin().setup(harness.value);
    await Promise.resolve();
    expect(rrwebOptions).toBeNull();

    harness.setCollectionState({ pageAllowed: true });
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    harness.setCollectionState({ errorEnabled: false });
    expect(stop).toHaveBeenCalledOnce();
    await expect(harness.invoke(errorEvent())).resolves.toBeNull();
    cleanup?.();
  });

  it("uploads a complete replay baseline before attaching it to an error", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin().setup(harness.value);
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    const emit = rrwebOptions?.emit as (
      value: unknown,
      checkout: boolean,
    ) => void;
    emit(
      { type: 4, timestamp: 1, data: { href: "https://example.test/" } },
      false,
    );
    emit(
      { type: 2, timestamp: 2, data: { node: { type: 0, childNodes: [] } } },
      false,
    );
    emit({ type: 3, timestamp: 3, data: { source: 0 } }, false);
    const reference = await harness.invoke(errorEvent());
    expect(reference).toEqual({
      type: "record_screen",
      artifactId: "artifact-1",
    });
    const [content, contentType] = harness.upload.mock.calls[0] ?? [];
    const artifact = decodeUploadedArtifact(
      content as Uint8Array,
      contentType,
    ) as {
      source: string;
      data: { scopes: Array<{ eventList: unknown[] }> };
    };
    expect(artifact.source).toBe("plugin-record-screen");
    expect(artifact.data.scopes[0]?.eventList).toHaveLength(3);
    cleanup?.();
  });

  it("drops a scope whose baseline alone exceeds the configured memory budget", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin({ memoryLimitBytes: 128 * 1024 }).setup(
      harness.value,
    );
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    const emit = rrwebOptions?.emit as (
      value: unknown,
      checkout: boolean,
    ) => void;
    emit({ type: 4, timestamp: 1, data: {} }, false);
    emit(
      { type: 2, timestamp: 2, data: { text: "x".repeat(140 * 1024) } },
      false,
    );
    expect(await harness.invoke(errorEvent())).toBeNull();
    expect(harness.warn).toHaveBeenCalledWith(
      "RECORD_SCREEN_SCOPE_EXCEEDS_MEMORY_LIMIT",
    );
    cleanup?.();
  });

  it("counts replay wrappers in the retained canonical-data memory budget", async () => {
    const harness = context();
    const memoryLimitBytes = 128 * 1024;
    const cleanup = recordScreenPlugin({ memoryLimitBytes }).setup(
      harness.value,
    );
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    const emit = rrwebOptions?.emit as (
      value: unknown,
      checkout: boolean,
    ) => void;
    const meta = { type: 4, timestamp: 1, data: {} };
    const emptySnapshot = { type: 2, timestamp: 2, data: { text: "" } };
    const rawEventBudget =
      memoryLimitBytes -
      new TextEncoder().encode(JSON.stringify(meta)).byteLength -
      new TextEncoder().encode(JSON.stringify(emptySnapshot)).byteLength;
    emit(meta, false);
    emit(
      {
        type: 2,
        timestamp: 2,
        data: { text: "x".repeat(rawEventBudget) },
      },
      false,
    );
    expect(await harness.invoke(errorEvent())).toBeNull();
    expect(harness.warn).toHaveBeenCalledWith(
      "RECORD_SCREEN_SCOPE_EXCEEDS_MEMORY_LIMIT",
    );
    cleanup?.();
  });

  it("does not upload a recording for a network failure", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin().setup(harness.value);
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    const emit = rrwebOptions?.emit as (
      value: unknown,
      checkout: boolean,
    ) => void;
    emit({ type: 4, timestamp: 1, data: {} }, false);
    emit(
      { type: 2, timestamp: 2, data: { node: { type: 0, childNodes: [] } } },
      false,
    );
    expect(await harness.invoke(networkEvent())).toBeNull();
    expect(harness.upload).not.toHaveBeenCalled();
    cleanup?.();
  });

  it("drops a replay that exceeds the configured post-gzip artifact budget", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin({
      artifactLimitBytes: 128 * 1024,
    }).setup(harness.value);
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    const emit = rrwebOptions?.emit as (
      value: unknown,
      checkout: boolean,
    ) => void;
    emit({ type: 4, timestamp: 1, data: {} }, false);
    emit(
      { type: 2, timestamp: 2, data: { node: { type: 0, childNodes: [] } } },
      false,
    );
    // Generate high-entropy incompressible text so post-gzip size exceeds 128 KiB.
    let seed = 0x12345678;
    const chars: string[] = [];
    for (let i = 0; i < 200 * 1024; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      chars.push(String.fromCharCode(33 + (seed % 90)));
    }
    emit(
      { type: 3, timestamp: 3, data: { text: chars.join("") } },
      false,
    );
    expect(await harness.invoke(errorEvent())).toBeNull();
    expect(harness.upload).not.toHaveBeenCalled();
    expect(harness.warn).toHaveBeenCalledWith(
      "RECORD_SCREEN_ARTIFACT_EXCEEDS_LIMIT",
    );
    cleanup?.();
  });

  it("clears buffer and restarts rrweb baseline whenever sessionId rotates", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin({ sampleRate: 1 }).setup(harness.value);
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    const initialCalls = rrwebRecordCount;
    const emit = rrwebOptions?.emit as (
      value: unknown,
      checkout: boolean,
    ) => void;
    emit({ type: 4, timestamp: 1, data: {} }, false);
    emit(
      { type: 2, timestamp: 2, data: { node: { type: 0, childNodes: [] } } },
      false,
    );
    harness.rotateSession("session-2");
    await vi.waitFor(() => expect(rrwebRecordCount).toBeGreaterThan(initialCalls));
    expect(await harness.invoke(errorEvent())).toBeNull();
    cleanup?.();
  });

  it("never attaches the previous user's frames before the session notification arrives", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin().setup(harness.value);
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    const emit = rrwebOptions?.emit as (value: unknown, checkout: boolean) => void;
    emit({ type: 4, timestamp: 1, data: {} }, false);
    emit({ type: 2, timestamp: 2, data: { node: {} } }, false);
    harness.switchSessionBeforeNotification("session-2");
    expect(await harness.invoke(errorEvent())).toBeNull();
    expect(harness.upload).not.toHaveBeenCalled();
    cleanup?.();
  });

  it("adds remote selectors to the default and local markers instead of replacing them", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin({ maskTextSelector: ".local" }).setup(harness.value);
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    harness.setCollectionState({
      recordScreenMaskTextSelector: ".foo",
      recordScreenBlockSelector: ".bar",
    });
    await vi.waitFor(() =>
      expect(rrwebOptions).toMatchObject({
        maskTextSelector: "[data-tracera-mask], .local, .foo",
        blockSelector: "[data-tracera-block], .bar",
      }),
    );
    const restarts = rrwebRecordCount;
    harness.setCollectionState({ recordScreenMaskTextSelector: "p[" });
    harness.setCollectionState({ recordScreenMaskTextSelector: "p[" });
    expect(harness.warn.mock.calls).toEqual([
      ["RECORD_SCREEN_REMOTE_SELECTOR_INVALID", "maskTextSelector"],
    ]);
    expect(rrwebRecordCount).toBe(restarts);
    cleanup?.();
  });

  it("strips query and fragment secrets from the recorded page URL", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin().setup(harness.value);
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    const emit = rrwebOptions?.emit as (value: unknown, checkout: boolean) => void;
    emit(
      {
        type: 4,
        timestamp: 1,
        data: {
          href: "https://example.test/reset?token=query-secret#access_token=hash-secret",
          width: 10,
          height: 20,
        },
      },
      false,
    );
    emit({ type: 2, timestamp: 2, data: { node: {} } }, false);
    await harness.invoke(errorEvent());
    const [content, contentType] = harness.upload.mock.calls[0] ?? [];
    const artifact = JSON.stringify(
      decodeUploadedArtifact(content as Uint8Array, contentType),
    );
    expect(artifact).toContain('"href":"https://example.test/reset","width":10,"height":20');
    expect(artifact).not.toContain("secret");
    cleanup?.();
  });

  it("keeps Canvas-on capture bounded and below the synchronous long-task budget", async () => {
    const harness = context();
    const cleanup = recordScreenPlugin({
      recordCanvas: true,
      memoryLimitBytes: 512 * 1024,
    }).setup(harness.value);
    await vi.waitFor(() => expect(rrwebOptions).not.toBeNull());
    const emit = rrwebOptions?.emit as (
      value: unknown,
      checkout: boolean,
    ) => void;
    const durations: number[] = [];
    for (let scope = 0; scope < 10; scope += 1) {
      emit(
        { type: 4, timestamp: scope * 1_000 + 1, data: {} },
        scope > 0,
      );
      emit(
        {
          type: 2,
          timestamp: scope * 1_000 + 2,
          data: { node: { type: 0, childNodes: [] } },
        },
        false,
      );
      for (let index = 0; index < 80; index += 1) {
        const started = performance.now();
        emit(
          {
            type: 3,
            timestamp: scope * 1_000 + index + 3,
            data: { source: 9, commands: "c".repeat(1_000) },
          },
          false,
        );
        durations.push(performance.now() - started);
      }
    }
    const reference = await harness.invoke(errorEvent());
    expect(reference).toEqual({
      type: "record_screen",
      artifactId: "artifact-1",
    });
    const [content, contentType] = harness.upload.mock.calls[0] ?? [];
    const artifact = decodeUploadedArtifact(
      content as Uint8Array,
      contentType,
    ) as {
      truncated: boolean;
      data: { scopes: Array<{ eventList: Array<{ data?: { source?: number } }> }> };
    };
    expect((content as Uint8Array).byteLength).toBeLessThanOrEqual(512 * 1024);
    expect(artifact.truncated).toBe(true);
    expect(artifact.data.scopes.length).toBeLessThan(10);
    expect(
      artifact.data.scopes.some((scope) =>
        scope.eventList.some((event) => event.data?.source === 9),
      ),
    ).toBe(true);
    const sorted = [...durations].sort((left, right) => left - right);
    expect(sorted[Math.floor(sorted.length * 0.99)]).toBeLessThanOrEqual(5);
    expect(Math.max(...durations)).toBeLessThan(50);
    cleanup?.();
  });
});
