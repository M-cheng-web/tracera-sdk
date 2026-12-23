import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseDurableCollectSuccessEnvelope,
  resolveSdkRoutes,
  TRACERA_PROTOCOL_LIMITS,
} from "@tracera/protocol";
import {
  acceptCollect,
  CollectBodyError,
  readCollectBody,
} from "../examples/custom-server/src/index";
import { createBrowserCollectTransport } from "../packages/browser/src/transport/collect";

const mixed = JSON.parse(
  readFileSync(new URL("../protocol/fixtures/tolerant/mixed-batch.json", import.meta.url), "utf8"),
);

function post(body: BodyInit, encoding?: string): Request {
  return new Request("https://collect.example/api/collect", {
    method: "POST",
    headers: { "content-type": "application/json", ...(encoding ? { "content-encoding": encoding } : {}) },
    body,
  });
}

describe("custom server reference", () => {
  it("receives a batch compressed by the real browser transport", async () => {
    const [template] = mixed.events;
    const events = Array.from({ length: 40 }, (_, index) => ({ ...template, eventId: `event-${index}` }));
    let received: Request | undefined;
    const transport = createBrowserCollectTransport({
      routes: resolveSdkRoutes("https://collect.example"),
      fetch: (async (url: string, init: RequestInit) => {
        received = new Request(url, { method: "POST", headers: init.headers!, body: init.body! });
        return new Response(null, { status: 202 });
      }) as typeof fetch,
    });
    await transport(JSON.stringify({ ...mixed, events }), new AbortController().signal, {});
    expect(received?.headers.get("content-encoding")).toBe("gzip");
    const body = (await readCollectBody(received!)) as { events: unknown[] };
    expect(body.events).toHaveLength(40);
    expect(acceptCollect(body).status).toBe(202);
  });

  it("limits the inflated size and refuses unknown encodings", async () => {
    const bomb = gzipSync(" ".repeat(TRACERA_PROTOCOL_LIMITS.collectBytes + 1));
    expect(bomb.byteLength).toBeLessThan(1_024);
    const status = (request: Request) =>
      readCollectBody(request).then(() => 200, (error: CollectBodyError) => error.status);
    expect(await status(post(bomb, "gzip"))).toBe(413);
    expect(await status(post("{}", "br"))).toBe(415);
    expect(await status(post("not gzip", "gzip"))).toBe(400);
    expect(await status(post("{", undefined))).toBe(400);
  });

  it("answers native delivery with a four-state receipt", () => {
    const eventIds = ["event-valid", "event-future", "event-broken"];
    const response = acceptCollect({
      ...mixed,
      meta: { ...mixed.meta, runtimePlatform: "android" },
      delivery: { schemaVersion: 1, batchId: "batch-1", eventIds },
    });
    const receipt = parseDurableCollectSuccessEnvelope(response.body, "batch-1", eventIds).result.deliveryReceipt;
    expect(receipt).toMatchObject({
      acceptedEventIds: ["event-valid"],
      skippedUnsupportedEventIds: ["event-future"],
      rejectedInvalidEventIds: ["event-broken"],
    });
  });
});
