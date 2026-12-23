import {
  BACKGROUND_FLUSH_BUDGET_MS,
  TRACERA_RUNTIME_PLATFORM,
  createMiniAppCore,
  type MiniAppAdapter,
  type RequestInstrumentationState,
} from "@tracera/miniapp-core";
import {
  TRACERA_CLIENT_EVENT,
  deepFreeze,
  safeAsync,
  safeClone,
  safeMessage,
  type CaptureNotice,
  type CommandResult,
  type ReportNotice,
  type RuntimeContextSnapshot,
} from "@tracera/internal-core";
import { resolveSdkRoutes } from "@tracera/protocol";
import { createInertUniAppClient } from "./inert-client";
import { UnsupportedUniPlatformError, systemMeta } from "./platform";
import {
  installUniRequestCollector,
  type UniRequestCollectorHandle,
} from "./request-collector";
import type {
  UniAppClient,
  UniAppContextSnapshot,
  UniAppLocalEventMap,
  UniAppLocalEventName,
  UniAppOptions,
  UniRequestFn,
} from "./types";

export {
  TRACERA_CLIENT_EVENT,
  TRACERA_EVENT_LABEL_ZH_CN,
  getTraceraEventLabelZhCn,
} from "@tracera/internal-core";
export type {
  BeforeEvent,
  CaptureNotice,
  CheckRequest,
  CheckRequestContext,
  CheckRequestResult,
  CommandResult,
  DiagnosticSummary,
  DiagnosticsSnapshot,
  ReportNotice,
  ResolveRequestHeaders,
  ResolveRequestHeadersContext,
  SdkRequestKind,
  SdkRequestMethod,
} from "@tracera/internal-core";
export {
  TRACERA_EVENT_CAPABILITY_PROFILE,
  TRACERA_EVENT_CAPABILITY_PROFILES,
  TRACERA_EVENT_NAME,
  TRACERA_EVENT_TYPE,
} from "@tracera/protocol";
export type {
  CollectEventV2,
  CollectRequestV2,
  EventType,
  JsonObject,
  JsonValue,
  MiniAppCollectEventV2,
} from "@tracera/protocol";
export type {
  UniAppClient,
  UniAppContextSnapshot,
  UniAppLocalEventMap,
  UniAppLocalEventName,
  UniAppOptions,
  UniLike,
  UniRequestFn,
  UniRequestResult,
  UniRequestReturn,
  UniRequestTask,
} from "./types";
export type { RequestInstrumentationState };

export function wrapRequest<T extends UniRequestFn>(
  client: UniAppClient,
  requestFn: T,
): T {
  return client.wrapRequest(requestFn);
}

const MAX_LOCAL_LISTENERS = 64;

function captureNotice(
  type: CaptureNotice["type"],
  name: string,
  result: CommandResult,
): CaptureNotice {
  return Object.freeze({
    outcome: result.status,
    type,
    name: name.slice(0, 120),
    ...(result.status === "accepted" && result.eventId
      ? { eventId: result.eventId }
      : {}),
    ...(result.status === "dropped" || result.status === "rejected"
      ? { reason: result.reason }
      : {}),
  });
}

function contextSnapshot(
  value: ReturnType<ReturnType<typeof createMiniAppCore>["contextSnapshot"]>,
): UniAppContextSnapshot {
  return Object.freeze({ ...value });
}

export function createTraceraUniApp(options: UniAppOptions): UniAppClient {
  if (!options?.uni || typeof options.uni.request !== "function") {
    return createInertUniAppClient(
      "UNI_RUNTIME_UNAVAILABLE",
      "uni.request is unavailable, so nothing is collected. For H5 builds set h5.optimization.treeShaking.enable to false in manifest.json.",
    );
  }
  let platform: ReturnType<typeof systemMeta>;
  try {
    platform = systemMeta(options.uni);
  } catch (error) {
    if (!(error instanceof UnsupportedUniPlatformError)) throw error;
    return createInertUniAppClient("UNI_PLATFORM_UNSUPPORTED", error.message);
  }
  const { runtimePlatform, framework: _framework, ...deviceMeta } = platform;
  const localListeners: {
    [K in UniAppLocalEventName]: Set<(payload: UniAppLocalEventMap[K]) => void>;
  } = {
    status: new Set(),
    diagnostic: new Set(),
    capture: new Set(),
    report: new Set(),
    "view-change": new Set(),
    "session-change": new Set(),
  };
  const emitLocal = <K extends UniAppLocalEventName>(
    name: K,
    payload: UniAppLocalEventMap[K],
  ) => {
    for (const listener of localListeners[name]) {
      safeAsync(() => listener(payload));
    }
  };
  // Always capture the raw unwrapped uni.request BEFORE patching so Tracera's
  // own self-reporting transport bypasses request instrumentation.
  const rawRequest = options.uni.request.bind(options.uni);
  const adapter: MiniAppAdapter = {
    runtime: options.uni as object,
    runtimePlatform,
    framework: "uniapp",
    request: (requestOptions) => rawRequest(requestOptions),
    getStorage: (key) =>
      typeof options.uni.getStorageSync === "function"
        ? options.uni.getStorageSync(key)
        : undefined,
    setStorage: (key, value) => {
      if (typeof options.uni.setStorageSync === "function") {
        options.uni.setStorageSync(key, value);
      }
    },
    systemMeta: () => deviceMeta,
  };
  const core = createMiniAppCore({
    adapter,
    serverUrl: options.serverUrl,
    ...(options.authentication
      ? { authentication: options.authentication }
      : {}),
    ...(options.accessKey ? { accessKey: options.accessKey } : {}),
    ...(options.environment ? { environment: options.environment } : {}),
    ...(options.appVersion ? { appVersion: options.appVersion } : {}),
    ...(options.user ? { user: options.user } : {}),
    ...(options.session ? { session: options.session } : {}),
    ...(options.tags ? { tags: options.tags } : {}),
    ...(options.collection ? { collection: options.collection } : {}),
    ...(options.batch ? { batch: options.batch } : {}),
    ...(options.requestExtensions === undefined
      ? {}
      : { requestExtensions: options.requestExtensions }),
    hooks: {
      ...(options.hooks?.resolvePageIdentity ? { resolvePageIdentity: options.hooks.resolvePageIdentity } : {}),
      ...(options.hooks?.beforeEvent
        ? { beforeEvent: options.hooks.beforeEvent }
        : {}),
      ...(options.hooks?.resolveRequestHeaders
        ? { resolveRequestHeaders: options.hooks.resolveRequestHeaders }
        : {}),
    },
    observers: {
      onReport(request) {
        if (localListeners.report.size === 0) return;
        const notice: ReportNotice = Object.freeze({
          request: deepFreeze(safeClone(request)),
        });
        emitLocal(TRACERA_CLIENT_EVENT.REPORT, notice);
      },
      onSessionChange() {
        const snapshot = contextSnapshot(core.contextSnapshot());
        if (snapshot.viewId) {
          emitLocal(TRACERA_CLIENT_EVENT.VIEW_CHANGE, snapshot);
        }
        emitLocal(TRACERA_CLIENT_EVENT.SESSION_CHANGE, snapshot);
      },
    },
    ...(options.debug === undefined ? {} : { debug: options.debug }),
    ...(options.optOut === undefined ? {} : { optOut: options.optOut }),
  });
  const routes = resolveSdkRoutes(options.serverUrl);
  const notify = (
    type: CaptureNotice["type"],
    name: string,
    result: CommandResult,
  ) => {
    emitLocal(TRACERA_CLIENT_EVENT.CAPTURE, captureNotice(type, name, result));
    return result;
  };
  const warn = (code: string, message?: string) => {
    const diagnostic = core.recordDiagnostic(code, message);
    emitLocal(TRACERA_CLIENT_EVENT.DIAGNOSTIC, diagnostic);
  };
  let requestCollector: UniRequestCollectorHandle;
  try {
    requestCollector = installUniRequestCollector({
      uni: options.uni,
      routes,
      enabled: options.integrations?.http !== false,
      ...(options.hooks?.checkRequest
        ? { checkRequest: options.hooks.checkRequest }
        : {}),
      captureContext: () => core.captureContext(),
      isEnabled: (url) => core.shouldCaptureHttp(url),
      warn,
      emit(candidate, frozenContext) {
        const data = candidate.data;
        const result = core.captureHttp({
          url: String(data.url ?? ""),
          method: String(data.method ?? "GET"),
          status: typeof data.status === "number" ? data.status : null,
          durationMs: Number(data.durationMs ?? 0),
          transportState:
            data.transportState === "completed"
              ? "completed"
              : data.transportState === "timeout"
                ? "timeout"
                : data.transportState === "aborted"
                  ? "aborted"
                  : "network_error",
          ...(candidate.occurredAt === undefined
            ? {}
            : { occurredAt: candidate.occurredAt }),
          ...(data.outcome === "success" || data.outcome === "failure"
            ? { outcome: data.outcome }
            : {}),
          ...(data.outcomeSource === "sdk_default" ||
          data.outcomeSource === "sdk_default_after_hook_failure" ||
          data.outcomeSource === "check_request"
            ? { outcomeSource: data.outcomeSource }
            : {}),
          ...(typeof data.outcomeMessage === "string"
            ? { outcomeMessage: data.outcomeMessage }
            : {}),
          ...(typeof data.requestId === "string"
            ? { requestId: data.requestId }
            : {}),
          ...(typeof data.traceId === "string" ? { traceId: data.traceId } : {}),
          context: frozenContext as RuntimeContextSnapshot,
          allowedAtStart: true,
        });
        notify("network", "http", result);
      },
    });
    core.setRequestInstrumentation?.(requestCollector.status);
  } catch (error) {
    void core.destroy().catch(() => undefined);
    throw error;
  }
  let state: "active" | "destroying" | "destroyed" = "active";
  let destroyPromise: Promise<void> | undefined;

  // The host listener and an application's own App hooks may both report the
  // same transition; only a real change is a fact.
  let appVisibility: "foreground" | "background" | undefined;
  const lifecycleCleanups: Array<() => void> = [];
  const client: UniAppClient = {
    track(name, data = {}, eventOptions = {}) {
      const opts =
        eventOptions && typeof eventOptions === "object" ? eventOptions : {};
      return notify(
        "custom",
        String(name),
        core.track(name, data, opts.attributes),
      );
    },
    reportError(error, eventOptions = {}) {
      const opts =
        eventOptions && typeof eventOptions === "object" ? eventOptions : {};
      return notify(
        "error",
        "handled",
        core.reportError(
          error,
          opts.attributes,
          opts.severity,
          opts.fingerprint,
        ),
      );
    },
    addBreadcrumb(input) {
      core.addBreadcrumb(input);
    },
    reportMetric(name, value, eventOptions = {}) {
      const opts =
        eventOptions && typeof eventOptions === "object" ? eventOptions : {};
      return notify(
        "performance",
        "custom_metric",
        core.reportMetric(
          name,
          value,
          opts.unit,
          opts.attributes,
        ),
      );
    },
    reportPageView(pageOptions) {
      if (!pageOptions || typeof pageOptions !== "object") {
        return notify("view", "page_view", { status: "rejected", reason: "invalid_input" });
      }
      const explicitPageIdentity =
        pageOptions.key !== undefined || pageOptions.name !== undefined
          ? {
              ...(pageOptions.key !== undefined ? { key: pageOptions.key } : {}),
              ...(pageOptions.name !== undefined ? { name: pageOptions.name } : {}),
            }
          : undefined;
      const result = core.pageShow(
        pageOptions.route,
        undefined,
        pageOptions.attributes,
        explicitPageIdentity,
      );
      if (result.status === "accepted") {
        emitLocal(
          TRACERA_CLIENT_EVENT.VIEW_CHANGE,
          contextSnapshot(core.contextSnapshot()),
        );
      }
      return notify("view", "page_view", result);
    },
    reportAppStartPerformance(kind, durationMs) {
      return notify(
        "performance",
        "app_start",
        core.appStartPerformance(kind, durationMs),
      );
    },
    reportPageRender(route, durationMs) {
      return notify(
        "performance",
        "screen_render",
        core.pageRender(route, durationMs),
      );
    },
    setUser(user) {
      if (state !== "active" || core.status().state === "destroyed") {
        return { status: "rejected", reason: "client_destroyed" };
      }
      try {
        core.setUser(user);
        return { status: "accepted" };
      } catch {
        return { status: "rejected", reason: "invalid_input" };
      }
    },
    clearUser() {
      if (state !== "active" || core.status().state === "destroyed") {
        return { status: "rejected", reason: "client_destroyed" };
      }
      core.clearUser();
      return { status: "accepted" };
    },
    optOut() {
      core.optOut();
    },
    optIn() {
      core.optIn();
    },
    isOptedOut: () => core.isOptedOut(),
    setTags(tags) {
      if (state !== "active" || core.status().state === "destroyed") {
        return { status: "rejected", reason: "client_destroyed" };
      }
      try {
        core.setTags(tags);
        return { status: "accepted" };
      } catch {
        return { status: "rejected", reason: "invalid_input" };
      }
    },
    resetSession() {
      return core.resetSession();
    },
    flush: () => core.flush(),
    onAppLaunch(kind = "cold") {
      notify("lifecycle", "app_start", core.appStart(kind));
    },
    async onAppHide() {
      if (appVisibility !== "background") {
        appVisibility = "background";
        notify("lifecycle", "app_background", core.appBackground("app_hide"));
      }
      await core.flush(BACKGROUND_FLUSH_BUDGET_MS);
    },
    onAppShow() {
      if (appVisibility === "foreground") return;
      appVisibility = "foreground";
      notify("lifecycle", "app_foreground", core.appForeground("app_show"));
    },
    onPageHide(reason = "pagehide") {
      const result = core.pageHide(reason);
      if (result.status === "accepted") {
        emitLocal(
          TRACERA_CLIENT_EVENT.VIEW_CHANGE,
          contextSnapshot(core.contextSnapshot()),
        );
      }
      notify("view", "page_end", result);
    },
    wrapRequest<T extends UniRequestFn>(requestFn: T): T {
      return requestCollector.wrapRequest(requestFn);
    },
    getContext: () => contextSnapshot(core.contextSnapshot()),
    getStatus() {
      const status = core.status();
      return Object.freeze({
        state,
        queueEvents: status.queueEvents,
        queueBytes: status.queueBytes,
        droppedEvents: status.droppedEvents,
        pageEndBeacon: "unsupported" as const,
        requestInstrumentation: requestCollector.status,
      });
    },
    getDiagnostics: () => core.diagnostics(),
    on(name, listener) {
      if (typeof listener !== "function") return () => undefined;
      const listeners = localListeners[name] as Set<typeof listener>;
      if (listeners.size >= MAX_LOCAL_LISTENERS) return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    off(name, listener) {
      (localListeners[name] as Set<typeof listener>).delete(listener);
    },
    destroy() {
      if (destroyPromise) return destroyPromise;
      destroyPromise = (async () => {
        state = "destroying";
        emitLocal(TRACERA_CLIENT_EVENT.STATUS, { state });
        try {
          requestCollector.restore();
        } catch (error) {
          warn("INTEGRATION_CLEANUP_FAILED", safeMessage(error));
        }
        for (const cleanup of lifecycleCleanups.splice(0).reverse()) {
          try {
            cleanup();
          } catch (error) {
            warn("INTEGRATION_CLEANUP_FAILED", safeMessage(error));
          }
        }
        try {
          await core.destroy();
        } finally {
          state = "destroyed";
          emitLocal(TRACERA_CLIENT_EVENT.STATUS, { state });
          for (const listeners of Object.values(localListeners))
            listeners.clear();
        }
      })();
      return destroyPromise;
    },
  };
  if (options.integrations?.lifecycle ?? true) {
    if (typeof options.uni.onAppShow === "function") {
      try {
        const onShow = () => {
          if (state !== "active") return;
          client.onAppShow();
        };
        options.uni.onAppShow(onShow);
        lifecycleCleanups.push(() => {
          if (typeof options.uni.offAppShow === "function") {
            options.uni.offAppShow(onShow);
          }
        });
      } catch (error) {
        warn("LIFECYCLE_INTEGRATION_FAILED", safeMessage(error));
      }
    }
    if (typeof options.uni.onAppHide === "function") {
      try {
        const onHide = () => {
          if (state !== "active") return;
          void client.onAppHide();
        };
        options.uni.onAppHide(onHide);
        lifecycleCleanups.push(() => {
          if (typeof options.uni.offAppHide === "function") {
            options.uni.offAppHide(onHide);
          }
        });
      } catch (error) {
        warn("LIFECYCLE_INTEGRATION_FAILED", safeMessage(error));
      }
    }
  }
  if (options.integrations?.errors ?? true) {
    if (typeof options.uni.onError === "function") {
      try {
        const onError = (error: unknown) => {
          if (state !== "active") return;
          notify("error", "javascript", core.reportJavaScriptError(error));
        };
        options.uni.onError(onError);
        lifecycleCleanups.push(() => {
          if (typeof options.uni.offError === "function") {
            options.uni.offError(onError);
          }
        });
      } catch (error) {
        warn("ERROR_INTEGRATION_FAILED", safeMessage(error));
      }
    }
    if (typeof options.uni.onUnhandledRejection === "function") {
      try {
        const onRejection = (event: { reason?: unknown }) => {
          if (state !== "active") return;
          notify(
            "error",
            "unhandled_rejection",
            core.reportUnhandledRejection(event?.reason),
          );
        };
        options.uni.onUnhandledRejection(onRejection);
        lifecycleCleanups.push(() => {
          if (typeof options.uni.offUnhandledRejection === "function") {
            options.uni.offUnhandledRejection(onRejection);
          }
        });
      } catch (error) {
        warn("REJECTION_INTEGRATION_FAILED", safeMessage(error));
      }
    }
  }
  return Object.freeze(client);
}

export { TRACERA_RUNTIME_PLATFORM };
