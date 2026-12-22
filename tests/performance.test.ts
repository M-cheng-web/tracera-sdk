import { describe, expect, it } from "vitest";
import { performance } from "node:perf_hooks";
import { SegmentedEventQueue } from "../packages/internal-core/src/index";

function percentile(values: number[], ratio: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] ?? Infinity;
}

describe("capture performance budgets", () => {
  it("keeps enqueue p95/p99 and individual synchronous work within budget", () => {
    const queue = new SegmentedEventQueue();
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
    const durations: number[] = [];
    for (let index = 0; index < 2_000; index += 1) {
      const started = performance.now();
      queue.enqueue(
        {
          eventId: `event-${index}`,
          timestamp: 1_800_000_000_000 + index,
          type: "custom",
          name: "performance_probe",
          pageUrl: "https://example.test/",
          viewId: "view-1",
          data: { index, text: "bounded" },
        },
        context,
      );
      durations.push(performance.now() - started);
    }
    const p95 = percentile(durations, 0.95);
    const p99 = percentile(durations, 0.99);
    const maximum = Math.max(...durations);
    expect(p95).toBeLessThanOrEqual(2);
    expect(p99).toBeLessThanOrEqual(5);
    expect(maximum).toBeLessThan(50);
    expect(queue.size).toBe(200);
  });
});
