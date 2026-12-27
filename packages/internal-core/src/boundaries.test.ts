import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TRACERA_EVENT_CAPABILITY_PROFILE,
  TRACERA_PROTOCOL_LIMITS,
  canonicalJsonBytes,
  type CollectRequestV2,
} from "@tracera/protocol";
import { boundErrorCandidate } from "./bounded-error";
import {
  extractJsErrorFrames,
  resolveJsErrorDebugMetadata,
  safeSerializeUnknown,
} from "./normalize-error";
import { TelemetryPipeline } from "./pipeline";
import type { RuntimeContextSnapshot, Transport } from "./types";
import { boundedText } from "./utils";

function context(): RuntimeContextSnapshot {
  return {
    revision: 0,
    viewId: "view-1",
    pageUrl: "https://app.test/",
    meta: {
      sdkName: "@tracera/test",
      sdkVersion: "1.0.0",
      runtimePlatform: "web",
      clientId: "client-1",
      sessionId: "session-1",
    },
  };
}

function createPipeline(transport: Transport, maxEvents = 100): TelemetryPipeline {
  return new TelemetryPipeline({
    capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
    context,
    maxEvents,
    transport,
  });
}

const custom = (order: number, text = "") => ({
  type: "custom" as const,
  name: "boundary_probe",
  data: { order, text },
});

afterEach(() => {
  delete (globalThis as { __TRACERA_DEBUG_IDS__?: unknown }).__TRACERA_DEBUG_IDS__;
});

describe("text and serialization bounds", () => {
  it("removes NUL and never leaves half an emoji", () => {
    expect(boundedText("a\u0000b", 10)).toBe("ab");
    expect(boundedText("\ud83d", 10)).toBe("");
    expect(boundedText("ab😀😀", 3)).toBe("ab😀");
    expect(boundedText("😀".repeat(3_000), 2_000)).toBe("😀".repeat(2_000));
  });

  it("visits a bounded number of nodes in a huge object", () => {
    let reads = 0;
    const wide = (depth: number): unknown =>
      depth === 0
        ? 1
        : Object.defineProperties(
            {},
            Object.fromEntries(
              Array.from({ length: 20 }, (_, index) => [
                `key${index}`,
                {
                  enumerable: true,
                  get: () => {
                    reads += 1;
                    return wide(depth - 1);
                  },
                },
              ]),
            ),
          );
    expect(safeSerializeUnknown(wide(4)).length).toBeLessThanOrEqual(2_000);
    expect(reads).toBeLessThan(15_000);
  });

  it("trims a deep error to fit the event limit instead of losing it", () => {
    const stack = "栈".repeat(16_000);
    const candidate = {
      type: "error" as const,
      name: "handled",
      data: {
        errorName: "Error",
        message: "deep",
        stack,
        causes: Array.from({ length: 3 }, () => ({ name: "Error", message: "cause", stack })),
        frames: Array.from({ length: 50 }, (_, index) => ({ file: `https://app.test/${index}.js` })),
        breadcrumbs: Array.from({ length: 30 }, () => ({ message: "x".repeat(300) })),
      },
    };
    const bounded = boundErrorCandidate(candidate as never);
    expect(canonicalJsonBytes(bounded as never)).toBeLessThan(TRACERA_PROTOCOL_LIMITS.eventBytes);
    expect(bounded.data).toMatchObject({ errorName: "Error", message: "deep", stack });
    const small = { ...candidate, data: { errorName: "Error", message: "small" } } as never;
    expect(boundErrorCandidate(small)).toBe(small);
  });
});

describe("debug ids", () => {
  const appId = "11111111-1111-4111-8111-111111111111";

  it("describes one frame and never credits a third-party file with an app id", () => {
    (globalThis as { __TRACERA_DEBUG_IDS__?: unknown }).__TRACERA_DEBUG_IDS__ = {
      "https://app.test/assets/index.js": appId,
    };
    const stack = [
      "Error: boom",
      "    at vendor (https://cdn.test/assets/index.js:3:7)",
      "    at app (https://app.test/assets/index.js:9:1)",
    ].join("\n");
    const frames = extractJsErrorFrames(stack, "https://app.test/");
    expect(frames.map((frame) => frame.debugId)).toEqual([undefined, appId]);
    const metadata = resolveJsErrorDebugMetadata(stack, {
      baseUrl: "https://app.test/",
      primaryLocation: { sourceUrl: "https://cdn.test/assets/index.js", line: 3, column: 7 },
    });
    expect(metadata.debugId).toBeUndefined();
    expect(metadata.bundlePath).toBe(frames[0]?.bundlePath);
  });

  it("disambiguates concatenated WeChat bundle modules and removes wrapper line offset via __TRACERA_DEBUG_ID_RANGES__", () => {
    const appId = "185513eb-26fb-46b3-ad60-d7f2539d73f6";
    const pageId = "6a704308-db5b-41ab-8911-8c901947b3dc";
    const bundleUrl =
      "http://127.0.0.1:40225/appservice/getmainpackagebundle.js?t=wechat&s=&v=abc123";
    const g = globalThis as Record<string, unknown>;
    const prevIds = g.__TRACERA_DEBUG_IDS__;
    const prevRanges = g.__TRACERA_DEBUG_ID_RANGES__;
    try {
      // Simulate WeChat executing app.js first (lines 9..15, build snippetLine=7)
      // and pages/index/index.js second (lines 2..3, build snippetLine=2) inside one bundle URL.
      g.__TRACERA_DEBUG_IDS__ = {
        [`Error\n    at ${bundleUrl}:15:5`]: appId,
        [`Error\n    at ${bundleUrl}:3:5`]: pageId,
      };
      g.__TRACERA_DEBUG_ID_RANGES__ = [
        [`Error\n    at ${bundleUrl}:15:5`, appId, 7],
        [`Error\n    at ${bundleUrl}:3:5`, pageId, 2],
      ];
      const stack = [
        "WeChatProbeError: boom",
        `    at c (${bundleUrl}:2:61)`,
        `    at u (${bundleUrl}:2:1157)`,
      ].join("\n");
      const frames = extractJsErrorFrames(stack);
      expect(frames).toHaveLength(2);
      expect(frames[0]?.debugId).toBe(pageId);
      expect(frames[0]?.line).toBe(1);
      expect(frames[0]?.column).toBe(61);
      expect(frames[1]?.debugId).toBe(pageId);
      expect(frames[1]?.line).toBe(1);
      expect(frames[1]?.column).toBe(1157);
      const metadata = resolveJsErrorDebugMetadata(stack);
      expect(metadata.debugId).toBe(pageId);
    } finally {
      g.__TRACERA_DEBUG_IDS__ = prevIds;
      g.__TRACERA_DEBUG_ID_RANGES__ = prevRanges;
    }
  });

  it("refuses cross-origin third-party attribution when relative bundlePath precedes full URL stack key", () => {
    const appId = "11111111-1111-4111-8111-111111111111";
    const g = globalThis as Record<string, unknown>;
    const prevIds = g.__TRACERA_DEBUG_IDS__;
    const prevRanges = g.__TRACERA_DEBUG_ID_RANGES__;
    try {
      // Exact injection order produced by tracera-sourcemaps.mjs: relative key first, stack key second.
      g.__TRACERA_DEBUG_IDS__ = {
        "assets/index.js": appId,
        "Error\n    at https://app.test/assets/index.js:2:20": appId,
      };
      g.__TRACERA_DEBUG_ID_RANGES__ = [
        ["Error\n    at https://app.test/assets/index.js:2:20", appId, 2],
      ];
      const thirdPartyStack = [
        "Error: widget crash",
        "    at widget (https://cdn.thirdparty.com/assets/index.js:1:10)",
      ].join("\n");
      const frames = extractJsErrorFrames(thirdPartyStack, "https://app.test/");
      expect(frames[0]?.debugId).toBeUndefined();
      const metadata = resolveJsErrorDebugMetadata(thirdPartyStack, {
        baseUrl: "https://app.test/",
        primaryLocation: {
          sourceUrl: "https://cdn.thirdparty.com/assets/index.js",
          line: 1,
          column: 10,
        },
      });
      expect(metadata.debugId).toBeUndefined();
    } finally {
      g.__TRACERA_DEBUG_IDS__ = prevIds;
      g.__TRACERA_DEBUG_ID_RANGES__ = prevRanges;
    }
  });

  it("keeps top-level line, primaryLocation, and explicitSource aligned when lineOffset > 0 in merged chunks", () => {
    const chunkA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const chunkB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const combinedUrl = "https://app.test/assets/combined.js";
    const g = globalThis as Record<string, unknown>;
    const prevIds = g.__TRACERA_DEBUG_IDS__;
    const prevRanges = g.__TRACERA_DEBUG_ID_RANGES__;
    try {
      g.__TRACERA_DEBUG_IDS__ = {
        "assets/combined.js": chunkA,
        [`Error\n    at ${combinedUrl}:50:1`]: chunkA,
        [`Error\n    at ${combinedUrl}:150:1`]: chunkB,
      };
      // chunkA spans 1..50 (offset 0), chunkB spans 101..150 (buildLine=50, offset=100)
      g.__TRACERA_DEBUG_ID_RANGES__ = [
        [`Error\n    at ${combinedUrl}:50:1`, chunkA, 50],
        [`Error\n    at ${combinedUrl}:150:1`, chunkB, 50],
      ];
      const stack = [
        "Error: chunkB boom",
        "    at internal (webpack:///internal.js:1:1)",
        `    at run (${combinedUrl}:112:8)`,
      ].join("\n");
      const metaWithPrimary = resolveJsErrorDebugMetadata(stack, {
        baseUrl: "https://app.test/",
        primaryLocation: { sourceUrl: combinedUrl, line: 112, column: 8 },
      });
      expect(metaWithPrimary.debugId).toBe(chunkB);
      expect(metaWithPrimary.line).toBe(12);
      expect(metaWithPrimary.bundlePath).toBe("assets/combined.js");

      // window.onerror explicitSource with and without stack
      const metaWithExplicit = resolveJsErrorDebugMetadata(undefined, {
        baseUrl: "https://app.test/",
        explicitFile: combinedUrl,
        explicitLine: 112,
        explicitColumn: 8,
      });
      expect(metaWithExplicit.debugId).toBe(chunkB);
      expect(metaWithExplicit.line).toBe(12);
      expect(metaWithExplicit.frames?.[0]?.line).toBe(12);
      expect(metaWithExplicit.frames?.[0]?.debugId).toBe(chunkB);
    } finally {
      g.__TRACERA_DEBUG_IDS__ = prevIds;
      g.__TRACERA_DEBUG_ID_RANGES__ = prevRanges;
    }
  });
});

describe("pipeline delivery boundaries", () => {
  it("drops queued events, keeps sending later ones, and ignores the old receipt", async () => {
    const requests: CollectRequestV2[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pipeline = createPipeline(async (body) => {
      requests.push(JSON.parse(body) as CollectRequestV2);
      if (requests.length === 1) await blocked;
      return {};
    }, 1);
    pipeline.emit(custom(1));
    pipeline.emit(custom(2));
    const pending = pipeline.flush();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    pipeline.discard();
    expect(pipeline.size).toBe(0);
    release();
    await pending;
    expect(requests).toHaveLength(1);
    pipeline.emit(custom(3));
    await pipeline.flush();
    expect(requests).toHaveLength(2);
  });

  it("hands every fitting segment to keepalive in the same task despite an in-flight request", async () => {
    const calls: Array<{ keepalive: boolean; bytes: number }> = [];
    const pipeline = createPipeline(
      (body, _signal, options) =>
        new Promise((resolve) => {
          calls.push({
            keepalive: options?.keepalive === true,
            bytes: new TextEncoder().encode(body).byteLength,
          });
          if (options?.keepalive) resolve({});
        }),
    );
    pipeline.emit(custom(0));
    void pipeline.flush({ budgetMs: 200 });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    for (let index = 1; index <= 20; index += 1) pipeline.emit(custom(index, "x".repeat(3_000)));
    void pipeline.flush({ keepalive: true, maxBatchBytes: 16 * 1024, maxTotalBytes: 48 * 1024 });
    await Promise.resolve();
    const beacons = calls.filter((call) => call.keepalive);
    expect(beacons.length).toBeGreaterThan(1);
    expect(beacons.reduce((total, call) => total + call.bytes, 0)).toBeLessThanOrEqual(48 * 1024);
  });
});
