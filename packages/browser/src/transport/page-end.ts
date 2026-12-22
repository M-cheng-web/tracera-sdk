import {
  safeMessage,
  type PreparedEvent,
  type TelemetryPipeline,
} from "@tracera/internal-core";
import {
  TRACERA_PROTOCOL_LIMITS,
  canonicalJsonBytes,
  parseBeaconRequest,
  utf8ByteLength,
  type JsonObject,
  type resolveSdkRoutes,
} from "@tracera/protocol";
import type { BeforeBeacon } from "../types";
import { BROWSER_KEEPALIVE_BUDGET_BYTES } from "./collect";

type SdkRoutes = ReturnType<typeof resolveSdkRoutes>;
const BEACON_MAX_BYTES = Math.min(
  TRACERA_PROTOCOL_LIMITS.beaconBytes,
  BROWSER_KEEPALIVE_BUDGET_BYTES,
);

function buildBoundedBeaconRequest(input: {
  beaconFields: Readonly<{ accessKey?: string; extensions?: JsonObject }>;
  meta: PreparedEvent["context"]["meta"];
  event: NonNullable<ReturnType<TelemetryPipeline["transformPrepared"]>["event"]>;
}) {
  const baseMeta = { ...input.meta, sentAt: Date.now() };
  const fullPayload = {
    schemaVersion: 2 as const,
    ...input.beaconFields,
    meta: baseMeta,
    event: input.event,
  };
  if (canonicalJsonBytes(fullPayload) <= BEACON_MAX_BYTES) {
    return parseBeaconRequest(fullPayload);
  }
  // Trim optional tags/attributes cleanly to stay strictly within the keepalive/beacon budget.
  const { tags: _droppedTags, ...trimmedMeta } = baseMeta;
  const trimmedEvent = { ...input.event };
  if ("attributes" in trimmedEvent) {
    delete (trimmedEvent as { attributes?: unknown }).attributes;
  }
  const compactPayload = {
    schemaVersion: 2 as const,
    ...input.beaconFields,
    meta: trimmedMeta,
    event: trimmedEvent,
  };
  return parseBeaconRequest(compactPayload);
}

export type PageEndBeaconStatus =
  | "unsupported"
  | "not_attempted"
  | "queued_to_browser"
  | "rejected_by_browser"
  | "dropped_by_hook"
  | "failed";

export function installPageEndBeacon(options: Readonly<{
  pipeline: TelemetryPipeline;
  routes: SdkRoutes;
  accessKey?: string | undefined;
  beforeBeacon?: BeforeBeacon | undefined;
  prepare: (event: PageTransitionEvent) => PreparedEvent | null;
  alreadySent: () => boolean;
  markSent: () => void;
  setStatus: (status: PageEndBeaconStatus) => void;
  warn: (code: string, message?: string) => void;
}>): () => void {
  if (typeof navigator.sendBeacon !== "function") return () => undefined;
  const listener = (event: PageTransitionEvent) => {
    if (options.alreadySent()) return;
    options.markSent();
    try {
      const prepared = options.prepare(event);
      if (!prepared) return;
      const transformed = options.pipeline.transformPrepared(prepared);
      if (!transformed.event) {
        options.setStatus("failed");
        return;
      }
      const defaults = Object.freeze({
        ...(options.accessKey ? { accessKey: options.accessKey } : {}),
      });
      let beaconFields: Readonly<{
        accessKey?: string;
        extensions?: JsonObject;
      }> = defaults;
      if (options.beforeBeacon) {
        let resolved: ReturnType<BeforeBeacon>;
        try {
          resolved = options.beforeBeacon(defaults);
        } catch {
          options.setStatus("failed");
          options.warn(
            "BEFORE_BEACON_FAILED",
            "The page-end Beacon was cancelled by its hook.",
          );
          return;
        }
        if (resolved === null) {
          options.setStatus("dropped_by_hook");
          return;
        }
        if (
          !resolved ||
          typeof resolved !== "object" ||
          Array.isArray(resolved) ||
          ("then" in resolved &&
            typeof (resolved as { then?: unknown }).then === "function") ||
          Object.keys(resolved).some(
            (key) => !new Set(["accessKey", "extensions"]).has(key),
          )
        ) {
          options.setStatus("failed");
          options.warn(
            "BEFORE_BEACON_FAILED",
            "The page-end Beacon hook returned an invalid value.",
          );
          return;
        }
        beaconFields = resolved;
      }
      const request = buildBoundedBeaconRequest({
        beaconFields,
        meta: prepared.context.meta,
        event: transformed.event,
      });
      const serialized = JSON.stringify(request);
      if (utf8ByteLength(serialized) > BROWSER_KEEPALIVE_BUDGET_BYTES) {
        options.setStatus("failed");
        options.warn(
          "BEACON_BUDGET_EXCEEDED",
          "The page-end Beacon exceeded the 48 KiB keepalive budget.",
        );
        return;
      }
      const queued = navigator.sendBeacon(
        options.routes.beaconUrl,
        new Blob([serialized], {
          type: "text/plain;charset=UTF-8",
        }),
      );
      options.setStatus(
        queued ? "queued_to_browser" : "rejected_by_browser",
      );
    } catch (error) {
      options.setStatus("failed");
      options.warn("BEACON_FAILED", safeMessage(error));
    }
  };
  window.addEventListener("pagehide", listener);
  return () => {
    window.removeEventListener("pagehide", listener);
  };
}
