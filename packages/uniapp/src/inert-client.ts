import { DiagnosticRegistry, randomId, type CommandResult } from "@tracera/internal-core";
import type { UniAppClient } from "./types";

/**
 * Stands in when the host cannot be observed. Telemetry is optional, so an
 * unusable runtime must never keep the application from mounting.
 */
export function createInertUniAppClient(code: string, message: string): UniAppClient {
  const diagnostics = new DiagnosticRegistry();
  diagnostics.record(code, message);
  console.warn(`[Tracera] ${code}: ${message}`);
  const context = Object.freeze({
    clientId: randomId("client"),
    sessionId: randomId("session"),
  });
  let optedOut = false;
  let state: "active" | "destroyed" = "active";
  const dropped = (): CommandResult =>
    state === "active"
      ? { status: "dropped", reason: "collection_policy" }
      : { status: "rejected", reason: "client_destroyed" };
  return Object.freeze<UniAppClient>({
    track: dropped,
    reportError: dropped,
    addBreadcrumb: () => undefined,
    reportMetric: dropped,
    reportPageView: dropped,
    reportAppStartPerformance: dropped,
    reportPageRender: dropped,
    setUser: dropped,
    clearUser: dropped,
    setTags: dropped,
    resetSession: dropped,
    optOut: () => {
      optedOut = true;
    },
    optIn: () => {
      optedOut = false;
    },
    isOptedOut: () => optedOut,
    flush: async () => undefined,
    onAppLaunch: () => undefined,
    onAppShow: () => undefined,
    onAppHide: async () => undefined,
    onPageHide: () => undefined,
    wrapRequest: (requestFn) => requestFn,
    getContext: () => context,
    getStatus: () =>
      Object.freeze({
        state,
        queueEvents: 0,
        queueBytes: 0,
        droppedEvents: 0,
        pageEndBeacon: "unsupported" as const,
        requestInstrumentation: "disabled" as const,
      }),
    getDiagnostics: () => diagnostics.snapshot(),
    on: () => () => undefined,
    off: () => undefined,
    destroy: async () => {
      state = "destroyed";
    },
  });
}
