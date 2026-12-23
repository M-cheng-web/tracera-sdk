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
