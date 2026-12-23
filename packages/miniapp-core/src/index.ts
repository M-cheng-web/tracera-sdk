import {
  BreadcrumbBuffer,
  DiagnosticRegistry,
  ErrorRateLimiter,
  SDK_VERSION,
  SessionManager,
  TelemetryPipeline,
  boundErrorCandidate,
  capturePageIdentity,
  classifyUserTransition,
  collectionPolicyCacheKey,
  randomId,
  safeMessage,
  stripControlChars,
  type CommandResult,
  type RuntimeContextSnapshot,
} from "@tracera/internal-core";
import {
  TRACERA_RUNTIME_PLATFORM,
  parseApplicationPageIdentity,
  parseJsonObject,
  parsePortableHttpUrl,
  sanitizeUrl,
  utf8ByteLength,
  type JsonObject,
} from "@tracera/protocol";
import {
  buildMiniAppErrorData,
  storedClientId,
  strictText,
  tryPatchHostMethod,
} from "./helpers";
import {
  BACKGROUND_FLUSH_BUDGET_MS,
  installMiniAppIntegrations,
} from "./integrations";
import { normalizeMiniAppOptions } from "./options";
import { MiniAppPolicyController } from "./policy";
import {
  createMiniAppRequestWrapper,
  type MiniAppRequestWrapperFact,
} from "./request-wrapper";
import { createMiniAppTransport } from "./transport";
import type {
  MiniAppCoreClient,
  MiniAppCoreOptions,
  RequestInstrumentationState,
} from "./types";

export * from "./types";
export {
  BACKGROUND_FLUSH_BUDGET_MS,
  TRACERA_RUNTIME_PLATFORM,
  createMiniAppRequestWrapper,
  installMiniAppIntegrations,
  stripControlChars,
  tryPatchHostMethod,
  type MiniAppRequestWrapperFact,
};

const activeRuntimes = new WeakSet<object>();
const SESSION_STORAGE_KEY_PREFIX = "tracera:session:v1:";
const SESSION_STORAGE_VERSION = 1;
const MINIAPP_SESSION_ID_PATTERN = /^session-[A-Za-z0-9_-]{8,120}$/u;
const MAX_TAG_BYTES = 32 * 1024;

type ActiveViewState = {
  id: string;
  route: string;
  pageIdentity?: RuntimeContextSnapshot["pageIdentity"];
  visibleStartedAt: number | null;
  visibleDurationMs: number;
};

export function createMiniAppCore(
  options: MiniAppCoreOptions,
): MiniAppCoreClient {
  const resolved = normalizeMiniAppOptions(options);
  if (activeRuntimes.has(options.adapter.runtime)) {
    throw new TypeError(
      "only one active Tracera client is allowed per runtime",
    );
  }

  const diagnostics = new DiagnosticRegistry();
  const breadcrumbs = new BreadcrumbBuffer(30);
  const errorRateLimiter = new ErrorRateLimiter();

  let optedOut = resolved.optedOut;
  let revision = 1;
  let destroyed = false;
  let requestInstrumentation: RequestInstrumentationState = "disabled";
  let clientId = optedOut ? randomId("client") : storedClientId(options.adapter);
  let userId = resolved.userId;
  let userName = resolved.userName;
  let tags = resolved.tags;
  let view: ActiveViewState | undefined;

  const policy = new MiniAppPolicyController(
    resolved.localCollection,
    diagnostics,
    () => {
      revision += 1;
    },
    {
      key: collectionPolicyCacheKey({
        serverUrl: resolved.routes.serverUrl,
        ...(resolved.accessKey ? { accessKey: resolved.accessKey } : {}),
      }),
      getItem: (key) => options.adapter.getStorage?.(key),
      setItem: (key, value) => options.adapter.setStorage?.(key, value),
      isEnabled: () => !optedOut,
    },
  );
  const session = new SessionManager({
    storageKeyPrefix: SESSION_STORAGE_KEY_PREFIX,
    storageVersion: SESSION_STORAGE_VERSION,
    scope: resolved.sessionScope,
    idleTimeoutMs: resolved.idleTimeoutMs,
    idPattern: MINIAPP_SESSION_ID_PATTERN,
    ...(resolved.sessionStorage ? { storage: resolved.sessionStorage } : {}),
    optedOut,
    ...(userId === undefined ? {} : { initialUserId: userId }),
    getDetailSessionSampleRate: () => policy.effective.detailSessionSampleRate,
  });

  let systemMeta = (() => {
    try {
      return options.adapter.systemMeta?.() ?? {};
    } catch {
      diagnostics.record("SYSTEM_META_FAILED");
      return {};
    }
  })();

  let ensureSession: (at?: number) => void = () => undefined;

  const context = (): RuntimeContextSnapshot => {
    policy.refreshExpired();
    return {
      revision,
      meta: {
        sdkName: resolved.sdkName,
        sdkVersion: SDK_VERSION,
        runtimePlatform: options.adapter.runtimePlatform,
        framework: options.adapter.framework,
        sessionId: session.id,
        clientId,
        ...(userId ? { userId } : {}),
        ...(userName ? { userName } : {}),
        ...(resolved.environment ? { environment: resolved.environment } : {}),
        ...(resolved.appVersion ? { appVersion: resolved.appVersion } : {}),
        ...systemMeta,
        ...(Object.keys(tags).length ? { tags } : {}),
        collectionPolicy: {
          appliedRevision: policy.effective.revision,
          detailSessionSelected: session.detailSessionSelected,
          detailSessionSampleRate: session.detailSessionSampleRate,
          localLocks: policy.effective.localLocks,
        },
      },
      ...(view
        ? {
            viewId: view.id,
            route: view.route,
            ...(view.pageIdentity ? { pageIdentity: view.pageIdentity } : {}),
          }
        : {}),
    };
  };

  const contextWithoutView = (_at = Date.now()): RuntimeContextSnapshot => {
    if (!session.isRotating) ensureSession(Date.now());
    const { viewId: _v, route: _r, pageIdentity: _p, ...base } = context();
    return base;
  };

  const pipeline = new TelemetryPipeline({
    capabilityProfile: resolved.capabilityProfile,
    context,
    transport: createMiniAppTransport({
      adapter: options.adapter,
      collectUrl: resolved.routes.collectUrl,
      ...(resolved.authentication === "tracera" && resolved.accessKey
        ? { accessKey: resolved.accessKey }
        : {}),
      ...(options.hooks?.resolveRequestHeaders
        ? { resolveRequestHeaders: options.hooks.resolveRequestHeaders }
        : {}),
      diagnostic: (code, message) => diagnostics.record(code, message),
    }),
    maxEvents: resolved.maxEvents,
    ...(options.hooks?.beforeEvent ? { beforeEvent: options.hooks.beforeEvent } : {}),
    ...(options.requestExtensions === undefined
      ? {}
      : { requestExtensions: options.requestExtensions }),
    ...(options.observers?.onReport ? { onReport: options.observers.onReport } : {}),
    onCollectionPolicy: (nextPolicy) => policy.applyRemote(nextPolicy),
    onInvalidCollectionPolicy: () => {
      diagnostics.record("COLLECTION_POLICY_INVALID");
    },
    shouldReadControl: () => true,
  });

  const deliver = async (budgetMs?: number): Promise<void> => {
    if (optedOut) return;
    await pipeline.flush(budgetMs === undefined ? {} : { budgetMs });
  };
  const timer = setInterval(() => void deliver(), resolved.flushIntervalMs);
  activeRuntimes.add(options.adapter.runtime);

  const emit = (
    type: "lifecycle" | "view" | "network" | "performance" | "error" | "custom",
    name: string,
    data: JsonObject,
    occurredAt?: number,
    attributes?: JsonObject,
    frozenContext?: RuntimeContextSnapshot,
  ): CommandResult => {
    if (destroyed) return { status: "rejected", reason: "client_destroyed" };
    if (optedOut) return { status: "dropped", reason: "opted_out" };
    if (!session.isRotating) ensureSession(Date.now());
    const filtered = policy.filterAndEnrichEvent(
      type,
      name,
      data,
      errorRateLimiter,
      breadcrumbs,
      frozenContext ? frozenContext.route : view?.route,
    );
    if (!filtered.allowed) {
      return { status: "dropped", reason: filtered.reason };
    }
    const candidate = {
      type,
      name,
      data: filtered.data,
      ...(occurredAt === undefined ? {} : { occurredAt }),
      ...(attributes === undefined ? {} : { attributes }),
    };
    return pipeline.emit(
      type === "error" ? boundErrorCandidate(candidate) : candidate,
      frozenContext,
    );
  };

  const pageHide: MiniAppCoreClient["pageHide"] = (
    reason = "pagehide",
    occurredAt = Date.now(),
  ) => {
    if (!view) return { status: "dropped", reason: "invalid_input" };
    if (!session.isRotating) ensureSession(Date.now());
    const current = view;
    const durationMs =
      current.visibleDurationMs +
      (current.visibleStartedAt === null
        ? 0
        : Math.max(0, occurredAt - current.visibleStartedAt));
    const frozen = context();
    const result = emit(
      "view",
      "page_end",
      { durationMs, reason },
      occurredAt,
      undefined,
      frozen,
    );
    view = undefined;
    revision += 1;
    return result;
  };

  // Entering a page after a long idle starts the new Session on that page.
  let enteringPage = false;

  const rotateSession = (at: number, onBeforeNewSession?: () => void) => {
    if (session.isRotating || destroyed) return;
    let route: string | undefined;
    let pageIdentity: RuntimeContextSnapshot["pageIdentity"];
    let viewWasVisible = false;
    session.rotate(at, {
      beforeRotate: ({ logicalEndAt }) => {
        route = view?.route;
        pageIdentity = view?.pageIdentity;
        viewWasVisible = view?.visibleStartedAt !== null;
        if (view) pageHide("session_reset", logicalEndAt);
        void deliver();
        onBeforeNewSession?.();
      },
      afterRotate: (_state, now) => {
        revision += 1;
        if (route && !enteringPage) {
          view = {
            id: randomId("view"),
            route,
            pageIdentity,
            visibleStartedAt: viewWasVisible ? now : null,
            visibleDurationMs: 0,
          };
          revision += 1;
          emit("view", "page_view", { navigationType: "session_reset" }, now);
        }
        try {
          options.observers?.onSessionChange?.();
        } catch {
          // Local observers cannot affect Session ownership or capture.
        }
      },
    });
  };

  ensureSession = (at = Date.now()) => {
    session.touch(at, (now) => rotateSession(now));
  };

  const setUser: MiniAppCoreClient["setUser"] = (user) => {
    if (destroyed) return;
    const nextUserId = user === null ? undefined : strictText(user.id, "user.id");
    const nextUserName =
      user === null || user.name === undefined
        ? undefined
        : strictText(user.name, "user.name");
    if (
      classifyUserTransition(userId, nextUserId).shouldRotateSession ||
      (nextUserId !== undefined && session.belongsToOtherUser(nextUserId))
    ) {
      rotateSession(Date.now(), () => {
        userId = nextUserId;
        userName = nextUserName;
        session.setUser(nextUserId);
        breadcrumbs.clear();
        errorRateLimiter.reset();
      });
      return;
    }
    void deliver();
    userId = nextUserId;
    userName = nextUserName;
    if (nextUserId !== undefined) session.setUser(nextUserId);
    revision += 1;
  };

  const internalEndpoints = [
    resolved.routes.collectUrl,
    resolved.routes.collectVerifyUrl,
    resolved.routes.beaconUrl,
    resolved.routes.artifactTicketUrl.replace(/\/upload-tickets$/u, ""),
    resolved.routes.pageSpyApiUrl,
  ]
    .map((value) => parsePortableHttpUrl(value))
    .filter((value): value is NonNullable<typeof value> => value !== null);

  const isInternalUrl = (candidate: string): boolean => {
    const parsed = parsePortableHttpUrl(candidate);
    if (!parsed) return false;
    return internalEndpoints.some(
      (endpoint) =>
        parsed.origin === endpoint.origin &&
        (parsed.pathname === endpoint.pathname ||
          parsed.pathname.startsWith(`${endpoint.pathname}/`)),
    );
  };

  return Object.freeze({
    appStart(kind = "unknown", occurredAt) {
      const at = occurredAt ?? Date.now();
      return emit("lifecycle", "app_start", { startKind: kind }, at, undefined, contextWithoutView(at));
    },
    appStartPerformance(kind, durationMs, occurredAt) {
      if (!Number.isFinite(durationMs) || durationMs <= 0) {
        return { status: "rejected", reason: "invalid_input" };
      }
      const at = occurredAt ?? Date.now();
      return emit("performance", "app_start", { startKind: kind, durationMs }, at, undefined, contextWithoutView(at));
    },
    appForeground(reason, occurredAt) {
      const at = occurredAt ?? Date.now();
      if (view && view.visibleStartedAt === null) view.visibleStartedAt = at;
      return emit("lifecycle", "app_foreground", reason ? { reason } : {}, at, undefined, contextWithoutView(at));
    },
    appBackground(reason, occurredAt) {
      const at = occurredAt ?? Date.now();
      if (view?.visibleStartedAt !== null && view) {
        view.visibleDurationMs += Math.max(0, at - view.visibleStartedAt);
        view.visibleStartedAt = null;
      }
      return emit("lifecycle", "app_background", reason ? { reason } : {}, at, undefined, contextWithoutView(at));
    },
    pageShow(route, occurredAt = Date.now(), attributes, explicitPageIdentity) {
      if (destroyed) return { status: "rejected", reason: "client_destroyed" };
      let stableRoute: string;
      let parsedAttributes: JsonObject | undefined;
      try {
        stableRoute = strictText(route, "route", 2_000);
        parsedAttributes =
          attributes === undefined ? undefined : parseJsonObject(attributes, "attributes");
      } catch (error) {
        diagnostics.record("INVALID_INPUT", safeMessage(error));
        return { status: "rejected", reason: "invalid_input" };
      }
      enteringPage = true;
      try {
        if (!session.isRotating) ensureSession(Date.now());
      } finally {
        enteringPage = false;
      }
      if (view) pageHide("navigation", occurredAt);
      const resolvedPageIdentity = (() => {
        if (explicitPageIdentity?.key || explicitPageIdentity?.name) {
          try {
            return Object.freeze(
              parseApplicationPageIdentity({
                key: explicitPageIdentity.key ?? stableRoute,
                ...(explicitPageIdentity.name
                  ? { name: explicitPageIdentity.name }
                  : {}),
              }),
            );
          } catch {
            diagnostics.record("PAGE_IDENTITY_INVALID");
            return undefined;
          }
        }
        return capturePageIdentity(
          options.hooks?.resolvePageIdentity,
          { route: stableRoute },
          () => diagnostics.record("PAGE_IDENTITY_INVALID"),
        );
      })();
      view = {
        id: randomId("view"),
        route: stableRoute,
        ...(resolvedPageIdentity ? { pageIdentity: resolvedPageIdentity } : {}),
        visibleStartedAt: occurredAt,
        visibleDurationMs: 0,
      };
      revision += 1;
      if (!optedOut) {
        breadcrumbs.push({
          ...(occurredAt !== undefined ? { timestamp: occurredAt } : {}),
          category: "navigation",
          level: "info",
          message: view.route,
        });
      }
      return emit("view", "page_view", { navigationType: options.adapter.framework }, occurredAt, parsedAttributes);
    },
    pageHide,
    pageRender(route, durationMs, occurredAt) {
      if (destroyed) return { status: "rejected", reason: "client_destroyed" };
      if (!Number.isFinite(durationMs) || durationMs < 0) {
        return { status: "rejected", reason: "invalid_input" };
      }
      let screenName: string;
      try {
        screenName = strictText(route, "route", 200);
      } catch (error) {
        diagnostics.record("INVALID_INPUT", safeMessage(error));
        return { status: "rejected", reason: "invalid_input" };
      }
      return emit(
        "performance",
        "screen_render",
        { screenName, durationMs, milestone: "first_frame" },
        occurredAt,
      );
    },
    track(name, data = {}, attributes) {
      if (destroyed) return { status: "rejected", reason: "client_destroyed" };
      try {
        const parsedName = strictText(name, "name", 120);
        const parsedData = parseJsonObject(data);
        const parsedAttributes =
          attributes === undefined ? undefined : parseJsonObject(attributes, "attributes");
        return emit("custom", parsedName, parsedData, undefined, parsedAttributes);
      } catch (error) {
        diagnostics.record("INVALID_INPUT", safeMessage(error));
        return { status: "rejected", reason: "invalid_input" };
      }
    },
    reportError(error, attributes, severity = "error", fingerprint) {
      return emit(
        "error",
        "handled",
        buildMiniAppErrorData(error, severity, fingerprint ? { fingerprint } : undefined),
        undefined,
        attributes,
      );
    },
    addBreadcrumb(input) {
      if (destroyed || optedOut) return;
      try {
        breadcrumbs.push(input);
      } catch (error) {
        diagnostics.record("INVALID_INPUT", safeMessage(error));
      }
    },
    reportJavaScriptError(error, attributes, severity = "error") {
      return emit(
        "error",
        "javascript",
        buildMiniAppErrorData(error, severity, { parseStringAsWeChat: true }),
        undefined,
        attributes,
      );
    },
    reportUnhandledRejection(error) {
      return emit("error", "unhandled_rejection", buildMiniAppErrorData(error, "error"));
    },
    reportMetric(name, value, unit, attributes) {
      if (destroyed) return { status: "rejected", reason: "client_destroyed" };
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { status: "rejected", reason: "invalid_input" };
      }
      try {
        const metricName = strictText(name, "metric.name", 120);
        const parsedUnit = unit ? strictText(unit, "metric.unit", 40) : undefined;
        const parsedAttributes =
          attributes === undefined ? undefined : parseJsonObject(attributes, "attributes");
        return emit(
          "performance",
          "custom_metric",
          {
            metricName,
            value,
            ...(parsedUnit ? { unit: parsedUnit } : {}),
          },
          undefined,
          parsedAttributes,
        );
      } catch (error) {
        diagnostics.record("INVALID_INPUT", safeMessage(error));
        return { status: "rejected", reason: "invalid_input" };
      }
    },
    shouldCaptureHttp(urlInput) {
      const sanitized = sanitizeUrl(urlInput);
      if (!sanitized || isInternalUrl(sanitized)) return false;
      return policy.allowsHttpUrl(
        sanitized,
        resolved.routes.collectUrl,
        session.detailSessionSelected,
      );
    },
    captureHttp(input) {
      const url = sanitizeUrl(input.url);
      if (!url || isInternalUrl(url)) {
        return { status: "dropped", reason: "collection_policy" };
      }
      if (
        input.allowedAtStart === false ||
        (input.allowedAtStart === undefined &&
          !policy.allowsHttpUrl(
            url,
            resolved.routes.collectUrl,
            session.detailSessionSelected,
          ))
      ) {
        return { status: "dropped", reason: "collection_policy" };
      }
      const status = input.status ?? null;
      const outcome =
        input.outcome ??
        (input.transportState === "completed" &&
        status !== null &&
        status >= 200 &&
        status <= 399
          ? "success"
          : "failure");
      const method = (input.method ?? "GET").toUpperCase();
      if (!destroyed && !optedOut) {
        breadcrumbs.push({
          ...(input.occurredAt !== undefined ? { timestamp: input.occurredAt } : {}),
          category: "http",
          level: outcome === "failure" ? "error" : "info",
          message: `${method} ${url} -> ${status ?? "err"} (${Math.max(0, Math.round(input.durationMs))}ms)`,
        });
      }
      return emit(
        "network",
        "http",
        {
          url,
          method,
          status,
          durationMs: Math.max(0, input.durationMs),
          transportState: input.transportState,
          outcome,
          outcomeSource: input.outcomeSource ?? "sdk_default",
          ...(input.outcomeMessage ? { outcomeMessage: input.outcomeMessage } : {}),
          ...(input.requestId ? { requestId: input.requestId } : {}),
          ...(input.traceId ? { traceId: input.traceId } : {}),
          ...(input.responseSize === undefined
            ? {}
            : { responseSize: Math.max(0, Math.round(input.responseSize)) }),
        },
        input.occurredAt,
        undefined,
        input.context,
      );
    },
    captureContext: () => {
      ensureSession(Date.now());
      return pipeline.captureContext();
    },
    contextSnapshot() {
      return Object.freeze({
        clientId,
        sessionId: session.id,
        ...(userId ? { userId } : {}),
        ...(userName ? { userName } : {}),
        ...(view
          ? {
              viewId: view.id,
              route: view.route,
              ...(view.pageIdentity ? { pageIdentity: view.pageIdentity } : {}),
            }
          : {}),
        ...(resolved.environment ? { environment: resolved.environment } : {}),
        ...(resolved.appVersion ? { appVersion: resolved.appVersion } : {}),
      });
    },
    resetSession() {
      if (destroyed) return { status: "rejected", reason: "client_destroyed" };
      rotateSession(Date.now());
      return { status: "accepted" };
    },
    setUser,
    clearUser: () => setUser(null),
    optOut() {
      if (destroyed || optedOut) return;
      optedOut = true;
      session.setOptedOut(true);
      breadcrumbs.clear();
      pipeline.discard();
    },
    optIn() {
      if (destroyed || !optedOut) return;
      breadcrumbs.clear();
      optedOut = false;
      clientId = storedClientId(options.adapter);
      policy.reloadFromCache();
      session.setOptedOut(false, Date.now());
      revision += 1;
    },
    isOptedOut: () => optedOut,
    setTags(values) {
      if (destroyed) return;
      const next: JsonObject = { ...tags };
      for (const [key, value] of Object.entries(values)) {
        strictText(key, "tag key", 120);
        if (value === null || value === undefined) delete next[key];
        else next[key] = value;
      }
      const parsed = parseJsonObject(next, "tags");
      if (utf8ByteLength(JSON.stringify(parsed)) > MAX_TAG_BYTES) {
        throw new TypeError("tags exceed byte limit");
      }
      tags = parsed;
      revision += 1;
    },
    updateSystemMeta(values) {
      if (destroyed) return;
      const next = { ...systemMeta };
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete next[key as keyof typeof next];
        else next[key as keyof typeof next] = value as never;
      }
      systemMeta = next;
      revision += 1;
    },
    flush: (budgetMs = 5_000) => deliver(budgetMs),
    diagnostics: () => diagnostics.snapshot(),
    recordDiagnostic: (code, message) => diagnostics.record(code, message),
    status: () =>
      Object.freeze({
        state: destroyed ? "destroyed" : "active",
        queueEvents: pipeline.size,
        queueBytes: pipeline.bytes,
        droppedEvents: pipeline.dropped,
        requestInstrumentation,
      }),
    setRequestInstrumentation(next: RequestInstrumentationState) {
      requestInstrumentation = next;
    },
    async destroy() {
      if (destroyed) return;
      if (view) pageHide("destroy");
      destroyed = true;
      clearInterval(timer);
      // Host integrations are removed by the public adapter before core
      // destroy. Release realm ownership immediately so a failed setup or a
      // normal teardown cannot block a replacement while final delivery runs.
      activeRuntimes.delete(options.adapter.runtime);
      await deliver(1_000).catch((error) => {
        diagnostics.record("DESTROY_FLUSH_FAILED", safeMessage(error));
      });
      try {
        pipeline.close();
      } finally {
        session.markDestroyed();
      }
    },
  });
}
