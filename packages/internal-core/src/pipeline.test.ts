import { describe, expect, it, vi } from "vitest";
import {
  TRACERA_EVENT_CAPABILITY_PROFILE,
  TRACERA_PROTOCOL_LIMITS,
  canonicalJsonBytes,
  type CollectRequestV2,
  type JsonObject,
} from "@tracera/protocol";
import { TelemetryPipeline } from "./pipeline";
import type { RuntimeContextSnapshot } from "./types";

function context(
  revision: number,
  sessionId: string,
  userId?: string,
): RuntimeContextSnapshot {
  return {
    revision,
    meta: {
      sdkName: "@tracera/test",
      sdkVersion: "1.0.0",
      runtimePlatform: "web",
      sessionId,
      clientId: "client-1",
      ...(userId ? { userId } : {}),
    },
    viewId: `view-${revision}`,
    pageUrl: "https://example.test/",
  };
}

function event(data: JsonObject = {}) {
  return {
    type: "custom" as const,
    name: "pipeline_probe",
    data,
  };
}

describe("telemetry pipeline", () => {
  it("stamps system fields and keeps identity changes in separate batches", async () => {
    let current = context(0, "session-old", "user-old");
    const requests: CollectRequestV2[] = [];
    const pipeline = new TelemetryPipeline({
      capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      context: () => current,
      maxEvents: 100,
      transport: async (body) => {
        const request = JSON.parse(body) as CollectRequestV2;
        requests.push(request);
        return {};
      },
    });

    expect(pipeline.emit(event({ order: "old" }))).toMatchObject({
      status: "accepted",
    });
    current = context(1, "session-new", "user-new");
    expect(pipeline.emit(event({ order: "new" }))).toMatchObject({
      status: "accepted",
    });
    await pipeline.flush();

    expect(requests).toHaveLength(2);
    expect(requests[0]?.meta).toMatchObject({
      sessionId: "session-old",
      userId: "user-old",
    });
    expect(requests[0]?.events[0]).toMatchObject({
      viewId: "view-0",
      data: { order: "old" },
    });
    expect(requests[1]?.meta).toMatchObject({
      sessionId: "session-new",
      userId: "user-new",
    });
  });

  it("reruns a requested flush after an active send without mixing work", async () => {
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const requests: CollectRequestV2[] = [];
    const pipeline = new TelemetryPipeline({
      capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      context: () => context(0, "session-1"),
      maxEvents: 100,
      transport: vi.fn(async (body: string) => {
        const request = JSON.parse(body) as CollectRequestV2;
        requests.push(request);
        if (requests.length === 1) await firstBlocked;
        return {};
      }),
    });

    pipeline.emit(event({ order: 1 }));
    const firstFlush = pipeline.flush();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    pipeline.emit(event({ order: 2 }));
    const secondFlush = pipeline.flush();
    releaseFirst();
    await Promise.all([firstFlush, secondFlush]);

    expect(requests).toHaveLength(2);
    expect(requests[0]?.events).toHaveLength(1);
    expect(requests[1]?.events).toHaveLength(1);
  });

  it("includes plugin signals in the exact body budget", async () => {
    const bodies: string[] = [];
    const requestExtensions = Object.fromEntries(
      Array.from({ length: 4 }, (_, index) => [
        `deployment${index}`,
        "d".repeat(3_900),
      ]),
    ) as JsonObject;
    const pipeline = new TelemetryPipeline({
      capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      context: () => context(0, "session-1"),
      maxEvents: 100,
      requestExtensions,
      transport: async (body) => {
        bodies.push(body);
        return {};
      },
    });
    expect(
      pipeline.setSignal("large-signal", {
        first: "s".repeat(3_900),
        second: "s".repeat(3_900),
      }),
    ).toEqual({ status: "accepted" });
    for (let index = 0; index < 4; index += 1) {
      const payload = Object.fromEntries([
        ["index", index],
        ...Array.from({ length: 16 }, (_, part) => [
          `part${part}`,
          "e".repeat(3_900),
        ]),
      ]) as JsonObject;
      expect(
        pipeline.emit(event(payload)).status,
      ).toBe("accepted");
    }
    await pipeline.flush();

    expect(bodies.length).toBeGreaterThan(1);
    expect(
      bodies.every(
        (body) => canonicalJsonBytes(JSON.parse(body)) <= TRACERA_PROTOCOL_LIMITS.collectBytes,
      ),
    ).toBe(true);
    expect(
      bodies.every(
        (body) =>
          JSON.stringify((JSON.parse(body) as CollectRequestV2).extensions) ===
          JSON.stringify(requestExtensions),
      ),
    ).toBe(true);
    expect(
      bodies.reduce(
        (total, body) =>
          total + (JSON.parse(body) as CollectRequestV2).events.length,
        0,
      ),
    ).toBe(4);
  });

  it("rejects oversized request extensions before accepting events", () => {
    expect(
      () =>
        new TelemetryPipeline({
          capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
          context: () => context(0, "session-1"),
          maxEvents: 10,
          requestExtensions: Object.fromEntries(
            Array.from({ length: 5 }, (_, index) => [
              `part${index}`,
              "x".repeat(3_900),
            ]),
          ),
          transport: vi.fn(),
        }),
    ).toThrow("REQUEST_EXTENSIONS_TOO_LARGE");
  });

  it("keeps repeating signals on the current context and consumes one-shot signals", async () => {
    let current = context(0, "session-old");
    const requests: CollectRequestV2[] = [];
    const pipeline = new TelemetryPipeline({
      capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      context: () => current,
      maxEvents: 100,
      transport: async (body) => {
        const request = JSON.parse(body) as CollectRequestV2;
        requests.push(request);
        return {};
      },
    });
    pipeline.setSignal("presence", { action: "presence" }, { repeat: true });
    pipeline.setSignal("activation", { action: "activate" });
    current = context(1, "session-new");
    await pipeline.flush();
    await pipeline.flush();

    const oldRequest = requests.find(
      (request) => request.meta.sessionId === "session-old",
    );
    const newRequests = requests.filter(
      (request) => request.meta.sessionId === "session-new",
    );
    expect(oldRequest?.pluginSignals).toEqual({
      activation: { action: "activate" },
    });
    expect(newRequests[0]?.pluginSignals).toEqual({
      presence: { action: "presence" },
    });
    expect(newRequests[1]?.pluginSignals).toEqual({
      presence: { action: "presence" },
    });
  });

  it("rejects a ninth plugin signal without adding delivery observers", async () => {
    const pipeline = new TelemetryPipeline({
      capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      context: () => context(0, "session-1"),
      maxEvents: 10,
      transport: async () => ({}),
    });
    for (let index = 0; index < 8; index += 1) {
      expect(pipeline.setSignal(`plugin-${index}`, { index })).toEqual({
        status: "accepted",
      });
    }
    expect(pipeline.setSignal("plugin-8", { index: 8 })).toEqual({
      status: "rejected",
      reason: "invalid_input",
    });
    await expect(pipeline.flush()).resolves.toBeUndefined();
  });

  it("rejects candidate attempts to inject pipeline-owned system fields", () => {
    const pipeline = new TelemetryPipeline({
      capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      context: () => context(0, "session-1"),
      maxEvents: 10,
      transport: vi.fn(),
    });
    expect(
      pipeline.emit({
        ...event(),
        eventId: "caller-owned",
      } as never),
    ).toEqual({ status: "rejected", reason: "invalid_input" });
    expect(pipeline.size).toBe(0);
  });

  it("pushes the caller's remaining budget into transport and stays closed", async () => {
    const pipeline = new TelemetryPipeline({
      capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      context: () => context(0, "session-1"),
      maxEvents: 10,
      transport: (_body, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        }),
    });
    const prepared = pipeline.prepare(event());
    pipeline.enqueuePrepared(prepared);
    const started = Date.now();
    await expect(pipeline.flush({ budgetMs: 25 })).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(250);
    expect(pipeline.dropped).toBe(0);
    pipeline.close();
    expect(pipeline.enqueuePrepared(prepared)).toEqual({
      status: "rejected",
      reason: "client_destroyed",
    });
  });

  it("handles Collect V2 four-state deliveryReceipt cleanly and preserves unreceipted IDs on 64 KiB truncation", async () => {
    const sentBatches: CollectRequestV2[] = [];
    const receipts: Array<{
      accepted: readonly string[];
      duplicate: readonly string[];
      skipped: readonly string[];
      rejected: readonly string[];
      unreceipted: readonly string[];
    }> = [];
    let attempt = 0;
    const pipeline = new TelemetryPipeline({
      capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      context: () => context(0, "session-1"),
      maxEvents: 10,
      shouldReadControl: () => true,
      onDeliveryReceipt: (_receipt, disposition) => {
        receipts.push({
          accepted: disposition.acceptedEventIds,
          duplicate: disposition.duplicateEventIds,
          skipped: disposition.skippedUnsupportedEventIds,
          rejected: disposition.rejectedInvalidEventIds,
          unreceipted: disposition.unreceiptedEventIds,
        });
      },
      transport: async (body) => {
        attempt += 1;
        const req = JSON.parse(body) as CollectRequestV2;
        sentBatches.push(req);
        const ids = req.events.map((e) => e.eventId);
        if (attempt === 1) {
          // Return 4 terminal states for first 4 events, omit 5th to simulate 64 KiB receipt truncation
          return {
            requestId: "req-receipt-1",
            body: {
              success: true,
              message: "",
              code: "SUCCESS",
              timestamp: Date.now(),
              requestId: "req-receipt-1",
              result: {
                schemaVersion: 2,
                collectionPolicy: {
                  schemaVersion: 2,
                  revision: 1,
                  expiresAt: Date.now() + 60_000,
                  basePerformanceEnabled: true,
                  networkEnabled: true,
                  errorEnabled: true,
                  behaviorCustomEnabled: true,
                  detailSessionSampleRate: 1,
                  ignoredPageUrlPrefixes: [],
                  ignoredHttpUrlPrefixes: [],
                },
                pluginControls: {},
                deliveryReceipt: {
                  schemaVersion: 1,
                  batchId: "batch-1",
                  acceptedEventIds: [ids[0]!],
                  duplicateEventIds: [ids[1]!],
                  skippedUnsupportedEventIds: [ids[2]!],
                  rejectedInvalidEventIds: [ids[3]!],
                },
              },
            },
          };
        }
        return {
          requestId: "req-receipt-2",
          body: {
            success: true,
            message: "",
            code: "SUCCESS",
            timestamp: Date.now(),
            requestId: "req-receipt-2",
            result: {
              schemaVersion: 2,
              collectionPolicy: {
                schemaVersion: 2,
                revision: 1,
                expiresAt: Date.now() + 60_000,
                basePerformanceEnabled: true,
                networkEnabled: true,
                errorEnabled: true,
                behaviorCustomEnabled: true,
                detailSessionSampleRate: 1,
                ignoredPageUrlPrefixes: [],
                ignoredHttpUrlPrefixes: [],
              },
              pluginControls: {},
              deliveryReceipt: {
                schemaVersion: 1,
                batchId: "batch-2",
                acceptedEventIds: ids,
              },
            },
          },
        };
      },
    });

    const emittedIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = pipeline.emit(event({ seq: i }));
      if (res.status === "accepted" && res.eventId) emittedIds.push(res.eventId);
    }
    await pipeline.flush();

    expect(sentBatches).toHaveLength(1);
    expect(receipts[0]).toEqual({
      accepted: [emittedIds[0]],
      duplicate: [emittedIds[1]],
      skipped: [emittedIds[2]],
      rejected: [emittedIds[3]],
      unreceipted: [emittedIds[4]],
    });
    // Only the 1 unreceipted event remains in queue; all 4 terminal IDs are never retried!
    expect(pipeline.size).toBe(1);

    await pipeline.flush();
    expect(sentBatches).toHaveLength(2);
    expect(sentBatches[1]?.events.map((e) => e.eventId)).toEqual([emittedIds[4]]);
    expect(pipeline.size).toBe(0);
  });

  it("enforces strict keepalive maxBatchBytes and maxTotalBytes without dropping overflow events", async () => {
    const sent: Array<{ bytes: number; keepalive?: boolean | undefined; count: number }> = [];
    const pipeline = new TelemetryPipeline({
      capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
      context: () => context(0, "session-1"),
      maxEvents: 100,
      transport: async (body, _signal, options) => {
        const parsed = JSON.parse(body) as CollectRequestV2;
        sent.push({
          bytes: Buffer.byteLength(body, "utf8"),
          keepalive: options.keepalive,
          count: parsed.events.length,
        });
        return {};
      },
    });
    for (let i = 0; i < 5; i += 1) {
      pipeline.emit(
        event({
          index: i,
          p1: "a".repeat(3_500),
          p2: "b".repeat(3_500),
          p3: "c".repeat(3_500),
          p4: "d".repeat(3_500),
        }),
      );
    }
    await pipeline.flush({
      keepalive: true,
      maxBatchBytes: 48 * 1024,
      maxTotalBytes: 48 * 1024,
    });

    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((batch) => batch.keepalive === true)).toBe(true);
    expect(sent.reduce((total, batch) => total + batch.bytes, 0)).toBeLessThanOrEqual(
      48 * 1024,
    );
    expect(pipeline.size).toBeGreaterThan(0);
    expect(sent.reduce((total, batch) => total + batch.count, 0) + pipeline.size).toBe(5);
  });
});
