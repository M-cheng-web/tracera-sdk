import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { resolveSdkRoutes } from "@tracera/protocol";
import type { ResolveRequestHeadersContext } from "@tracera/internal-core";
import { sha256Hex, sha256HexSync } from "../platform/response";
import { uploadRecordScreenArtifact } from "./artifact";

function envelope(result: unknown, requestId: string): Response {
  return new Response(
    JSON.stringify({
      success: true,
      message: "",
      code: "SUCCESS",
      result,
      timestamp: Date.now(),
      requestId,
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-request-id": requestId,
      },
    },
  );
}

describe("record-screen artifact request headers", () => {
  it("uses the same final-header semantics for ticket, upload and complete", async () => {
    const routes = resolveSdkRoutes("https://collector.example/api");
    const contexts: ResolveRequestHeadersContext[] = [];
    const requests: Array<Readonly<{ url: string; headers: Headers }>> = [];
    let artifactId = "";
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, headers: new Headers(init?.headers) });
      if (url === routes.artifactTicketUrl) {
        artifactId = String(
          (JSON.parse(String(init?.body)) as { artifactId: string }).artifactId,
        );
        return envelope(
          {
            status: "upload_required",
            artifactId,
            ticketId: "ticket-1",
            ticketToken: "ticket-token-1",
            uploadUrl: routes.artifactUploadUrl(artifactId, "ticket-1"),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
          "request-ticket",
        );
      }
      if (url === routes.artifactUploadUrl(artifactId, "ticket-1")) {
        return envelope({ status: "uploaded" }, "request-upload");
      }
      return envelope(
        { status: "committed", artifactId },
        "request-complete",
      );
    });

    const result = await uploadRecordScreenArtifact({
      content: new TextEncoder().encode("recording"),
      contentType: "application/json",
      sessionId: "session-1",
      fetch: fetch as unknown as typeof globalThis.fetch,
      routes,
      accessKey: "tracera-key",
      resolveRequestHeaders(context) {
        contexts.push(context);
        const headers = { ...context.defaultHeaders };
        delete headers["x-tracera-access-key"];
        headers.authorization = `Bearer ${context.kind}`;
        return headers;
      },
    });
    expect(result).toEqual({ type: "record_screen", artifactId });

    expect(contexts.map(({ kind }) => kind)).toEqual([
      "artifact_ticket",
      "artifact_upload",
      "artifact_complete",
    ]);
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.headers.has("x-tracera-access-key")).toBe(false);
      expect(request.headers.get("authorization")).toMatch(/^Bearer artifact_/u);
    }
    expect(requests[1]?.headers.get("x-tracera-artifact-ticket")).toBe(
      "ticket-token-1",
    );
    expect(requests[2]?.headers.get("x-tracera-artifact-ticket")).toBe(
      "ticket-token-1",
    );
  });

  it("computes standard SHA-256 without Web Crypto subtle in plain HTTP environments", async () => {
    const samples = [
      new Uint8Array(0),
      new TextEncoder().encode("abc"),
      new TextEncoder().encode("tracera plain-http fallback ".repeat(150)),
    ];
    for (const sample of samples) {
      const expected = createHash("sha256").update(sample).digest("hex");
      expect(sha256HexSync(sample)).toBe(expected);
    }

    const originalSubtle = Object.getOwnPropertyDescriptor(
      globalThis.crypto,
      "subtle",
    );
    Object.defineProperty(globalThis.crypto, "subtle", {
      configurable: true,
      value: undefined,
    });
    try {
      const payload = new TextEncoder().encode("http-dev-recording-payload");
      const expected = createHash("sha256").update(payload).digest("hex");
      await expect(sha256Hex(payload)).resolves.toBe(expected);
    } finally {
      if (originalSubtle) {
        Object.defineProperty(globalThis.crypto, "subtle", originalSubtle);
      }
    }
  });
});
