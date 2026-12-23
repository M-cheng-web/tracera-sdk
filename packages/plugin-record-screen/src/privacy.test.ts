// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { gunzipSync } from "node:zlib";
import type { ErrorAttachmentProvider, PluginContext } from "@tracera/browser/plugin";
import { recordScreenPlugin } from "./index";

afterEach(() => {
  document.body.innerHTML = "";
});

/** Records with the real rrweb and returns the uploaded replay as text. */
async function recordPage(html: string): Promise<string> {
  document.body.innerHTML = html;
  let provider: ErrorAttachmentProvider | undefined;
  let artifact = "";
  const uploadRecordScreen = async (content: Uint8Array, contentType?: string) => {
    artifact = new TextDecoder().decode(
      contentType === "application/gzip" ? gunzipSync(content) : content,
    );
    return { type: "record_screen" as const, artifactId: "artifact-1" };
  };
  const identity = {
    clientId: "client-1",
    sessionId: "session-1",
    viewId: "view-1",
    pageUrl: "https://example.test/",
  };
  const unsubscribe = () => () => undefined;
  const cleanup = recordScreenPlugin().setup({
    report: () => ({ status: "accepted" }),
    flush: async () => undefined,
    signal: () => ({ status: "accepted" }),
    getContext: () => identity,
    getCollectionState: () => ({ pageAllowed: true, errorEnabled: true, policyRevision: 0 }),
    onCollectionStateChange: unsubscribe,
    onViewChange: unsubscribe,
    onSessionChange: unsubscribe,
    onControl: unsubscribe,
    onDestroy: unsubscribe,
    artifacts: {
      registerErrorAttachmentProvider: (next: ErrorAttachmentProvider) => {
        provider = next;
        return () => undefined;
      },
    },
    warn: () => undefined,
  } as unknown as PluginContext);
  try {
    await vi.waitFor(
      async () => {
        await provider?.({
          event: {
            eventId: "event-1",
            timestamp: Date.now(),
            type: "error",
            name: "handled",
            pageUrl: identity.pageUrl,
            viewId: identity.viewId,
            data: { severity: "error", errorName: "Error", message: "boom" },
          },
          uploadRecordScreen,
        });
        expect(artifact).not.toBe("");
      },
      { timeout: 4_000 },
    );
  } finally {
    cleanup?.();
  }
  return artifact;
}

describe("documented privacy markers", () => {
  it("keep marked content out of a real rrweb snapshot", async () => {
    const replay = await recordPage(`
      <p>visible-text</p>
      <section data-tracera-block><b>blocked-secret</b></section>
      <p data-tracera-mask>masked-secret <b>nested-secret</b></p>
      <input value="input-secret">
    `);
    expect(replay).toContain("visible-text");
    for (const secret of ["blocked-secret", "masked-secret", "nested-secret", "input-secret"]) {
      expect(replay).not.toContain(secret);
    }
  });
});
