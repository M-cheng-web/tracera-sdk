import {
  BreadcrumbBuffer,
  ErrorRateLimiter,
  classifyUserTransition,
  randomId,
  safeMessage,
  type BreadcrumbInput,
  type CommandResult,
  type EventCandidate,
  type RuntimeContextSnapshot,
  type TelemetryPipeline,
} from "@tracera/internal-core";
import {
  resolveSdkRoutes,
  type JsonObject,
} from "@tracera/protocol";
import type { ClickCollector } from "./collectors/click";
import type { ExposureCollector } from "./collectors/exposure";
import {
  baseBrowserEvent,
  buildClientContextSnapshot,
  buildPipelineContextSnapshot,
  buildReportErrorCandidate,
  buildReportMetricCandidate,
  buildTrackCandidate,
  freezeJson,
  mergeBrowserTags,
  parseReportPageViewOptions,
  parseSetUserInput,
  runCleanups,
} from "./command-inputs";
import { BrowserErrorAttachmentCoordinator } from "./error-attachments";
import {
  createBrowserPipeline,
  installBrowserCollectors,
} from "./install-collectors";
import { BrowserLocalEventBus } from "./local-events";
import { normalizeOptions, TraceraConfigError } from "./options";
import { BrowserPluginHost } from "./plugin-host";
import { BrowserPolicyController } from "./policy-controller";
import {
  BrowserSessionController,
  createClientId,
  currentPageUrl,
} from "./session-controller";
import { uploadRecordScreenArtifact } from "./transport/artifact";
import type {
  ClickRegistrationOptions,
  ClientContextSnapshot,
  ExposureOptions,
  LocalEventMap,
  LocalEventName,
  PluginUseResult,
  ResolvedTraceraOptions,
  TraceraClient,
  TraceraOptions,
  TraceraPlugin,
} from "./types";
import {
  BrowserViewController,
  type ExplicitPageIdentityInput,
  type PendingNavigation,
  type ViewSessionRotationDeps,
} from "./view-controller";

type Cleanup = () => void;
type ClientState = "active" | "destroying" | "destroyed";

let activeClient: BrowserClient | null = null;

class BrowserClient implements TraceraClient {
  readonly #options: ResolvedTraceraOptions;
  readonly #routes: ReturnType<typeof resolveSdkRoutes>;
  readonly #pipeline: TelemetryPipeline;
  readonly #cleanups: Cleanup[] = [];
  readonly #clickCollector: ClickCollector | null;
  readonly #exposureCollector: ExposureCollector | null;
  readonly #events: BrowserLocalEventBus;
  readonly #breadcrumbs = new BreadcrumbBuffer(30);
  readonly #errorRateLimiter = new ErrorRateLimiter();
  readonly #originalFetch: typeof fetch;
  readonly #policy: BrowserPolicyController;
  readonly #session: BrowserSessionController;
  readonly #views = new BrowserViewController();
  readonly #errorAttachments = new BrowserErrorAttachmentCoordinator();
  readonly #pluginHost = new BrowserPluginHost();

  #state: ClientState = "active";
  #optedOut: boolean;
  #unloading = false;
  #clientId: string;
  #userId: string | undefined;
  #userName: string | undefined;
  #tags: JsonObject;
  #contextRevision = 0;
  #restartBlankScreen: () => void = () => undefined;
  #destroyPromise: Promise<void> | null = null;

  constructor(options: TraceraOptions) {
    if (
      typeof window === "undefined" ||
      typeof document === "undefined" ||
      typeof fetch !== "function"
    ) {
      throw new TraceraConfigError("createTracera requires a browser runtime");
    }
    this.#options = normalizeOptions(options);
    this.#events = new BrowserLocalEventBus(this.#options.debug);
    this.#optedOut = this.#options.optOut;
    this.#clientId = this.#optedOut ? randomId("client") : createClientId();
    this.#policy = new BrowserPolicyController({
      serverUrl: this.#options.serverUrl,
      ...(this.#options.accessKey ? { accessKey: this.#options.accessKey } : {}),
      localPolicy: this.#options.collection,
      optedOut: this.#optedOut,
      onPolicyChange: () => {
        this.#contextRevision += 1;
        this.#notifyCollectionStateChange();
      },
      warn: (code, msg) => this.#events.warn(code, msg),
    });
    this.#session = new BrowserSessionController({
      scope: this.#options.sessionScope,
      idleTimeoutMs: this.#options.idleTimeoutMs,
      optedOut: this.#optedOut,
      initialUserId: this.#options.userId,
      getDetailSessionSampleRate: () => this.#policy.effective.detailSessionSampleRate,
    });
    this.#cleanups.push(
      this.#session.setupBroadcastChannel(this.#policy.cacheKey, {
        isActive: () => this.#state === "active",
        onConflict: () => {
          this.#breadcrumbs.clear();
          this.#rotateSession();
        },
        onAuthRotate: () => {
          this.#breadcrumbs.clear();
          this.#errorRateLimiter.reset();
          this.#rotateSession();
        },
        hasUser: () => this.#userId !== undefined,
      }),
    );
    this.#routes = resolveSdkRoutes(this.#options.serverUrl);
    this.#originalFetch = window.fetch.bind(window);
    this.#userId = this.#options.userId;
    this.#userName = this.#options.userName;
    this.#tags = freezeJson(this.#options.tags);
    this.#pipeline = createBrowserPipeline({
      options: this.#options,
      routes: this.#routes,
      fetch: this.#originalFetch,
      context: () => this.#pipelineContext(),
      onReport: (request) => this.#events.emitReport(request),
      onPluginControl: (name, control) => this.#pluginHost.notifyControl(name, control),
      onInvalidPluginControl: (name) =>
        this.#pluginHost.failClosedControl(name, (code, msg) => this.#events.warn(code, msg)),
      pluginControlNames: () => this.#pluginHost.subscribedControlNames(),
      onCollectionPolicy: (policy) => this.#policy.applyRemote(policy, this.#optedOut),
      warn: (code, msg) => this.#events.warn(code, msg),
    });
    try {
      const installed = installBrowserCollectors({
        options: this.#options,
        routes: this.#routes,
        pipeline: this.#pipeline,
        breadcrumbs: this.#breadcrumbs,
        isActive: () => this.#state === "active",
        isOptedOut: () => this.#optedOut,
        changeView: (u, r, ref, attrs, tr) => {
          this.#changeView(u, r, ref, attrs, tr);
        },
        captureContext: (touch) => this.#captureContext(touch),
        documentContext: () => this.#views.documentContext(() => this.#captureContext()),
        contextAt: (occurredAt) => this.#views.contextAt(occurredAt),
        enqueue: (e, a, t, c) => this.#enqueue(e, a, t, c),
        enqueueError: (candidate) => {
          this.#enqueueError(candidate);
        },
        touch: () => this.#touch(),
        pauseViewVisibility: (at) => this.#views.pauseVisibility(at),
        resumeViewVisibility: (at) => this.#views.resumeVisibility(at),
        onPageHideReleaseErrors: () => {
          this.#unloading = true;
          this.#errorAttachments.releaseOnPageHide();
        },
        onPageRestored: () => {
          this.#unloading = false;
        },
        isDispatchingLocalEvent: () => this.#events.isDispatching,
        isErrorCollectionEnabled: () => this.#policy.effective.errorEnabled,
        preparePageEnd: (event) =>
          this.#views.buildPageEnd(event.persisted ? "bfcache" : "pagehide", Date.now()),
        shouldSkipPageEndBeacon: () =>
          this.#optedOut ||
          this.#views.isPageEndSent ||
          !this.#policy.shouldCollectCandidate(
            baseBrowserEvent("view", "page_end", { durationMs: 0, reason: "pagehide" }),
            this.#session.detailSessionSelected,
            currentPageUrl(),
          ),
        markPageEndSent: () => this.#views.markPageEndSent(),
        setPageEndBeaconStatus: (status) => this.#views.setPageEndBeacon(status),
        warn: (code, msg) => this.#events.warn(code, msg),
      });
      this.#clickCollector = installed.clickCollector;
      this.#exposureCollector = installed.exposureCollector;
      this.#restartBlankScreen = installed.restartBlankScreen;
      this.#cleanups.push(...installed.cleanups);
    } catch (error) {
      runCleanups(this.#cleanups);
      this.#cleanups.length = 0;
      this.#pipeline.close();
      throw error;
    }
  }

  #notifyCollectionStateChange(): void {
    this.#pluginHost.notifyCollectionStateChange(
      this.#policy.collectionState(this.#optedOut, currentPageUrl()),
    );
  }

  #snapshot(): ClientContextSnapshot {
    return buildClientContextSnapshot({
      clientId: this.#clientId,
      sessionId: this.#session.id,
      viewId: this.#views.viewId,
      view: this.#views.currentView,
      userId: this.#userId,
      userName: this.#userName,
      options: this.#options,
    });
  }

  #touch(): void {
    this.#session.touch(Date.now(), (now) => this.#rotateSession(now));
  }

  #enqueue(
    event: EventCandidate,
    allowDestroying = false,
    touch = true,
    context?: RuntimeContextSnapshot,
  ): CommandResult {
    if (this.#state === "destroyed" || (this.#state === "destroying" && !allowDestroying)) {
      return this.#events.notifyCapture(event, { status: "rejected", reason: "client_destroyed" });
    }
    if (this.#optedOut) {
      return this.#events.notifyCapture(event, { status: "dropped", reason: "opted_out" });
    }
    if (this.#state === "active" && touch) this.#touch();
    if (!this.#policy.shouldCollectCandidate(event, this.#session.detailSessionSelected, currentPageUrl())) {
      return this.#events.notifyCapture(event, { status: "dropped", reason: "collection_policy" });
    }
    return this.#events.notifyCapture(event, this.#pipeline.emit(event, context));
  }

  #enqueueError(candidate: EventCandidate): CommandResult {
    return this.#errorAttachments.enqueueError(candidate, {
      isActive: () => this.#state === "active",
      isOptedOut: () => this.#optedOut,
      isUnloading: () => this.#unloading,
      shouldCollect: (event) =>
        this.#policy.shouldCollectCandidate(event, this.#session.detailSessionSelected, currentPageUrl()),
      ignoredErrorPatterns: () => this.#policy.effective.ignoredErrorPatterns,
      errorRateLimiter: this.#errorRateLimiter,
      breadcrumbs: this.#breadcrumbs,
      pipeline: this.#pipeline,
      touch: () => this.#touch(),
      warn: (code, msg) => this.#events.warn(code, msg),
      notifyCapture: (event, result) => this.#events.notifyCapture(event, result),
      uploadRecordScreen: (content, context, contentType = "application/json", signal) =>
        uploadRecordScreenArtifact({
          content,
          contentType,
          sessionId: context.meta.sessionId,
          fetch: this.#originalFetch,
          routes: this.#routes,
          signal,
          accessKey: this.#options.accessKey,
          resolveRequestHeaders: this.#options.hooks.resolveRequestHeaders,
          diagnostic: (code, msg) => this.#events.warn(code, msg),
        }),
    });
  }

  #pipelineContext(): RuntimeContextSnapshot {
    this.#policy.refreshExpired();
    return buildPipelineContextSnapshot({
      revision: this.#contextRevision,
      viewId: this.#views.viewId,
      view: this.#views.currentView,
      options: this.#options,
      sessionId: this.#session.id,
      clientId: this.#clientId,
      userId: this.#userId,
      userName: this.#userName,
      tags: this.#tags,
      attribution: this.#session.attribution,
      collectionPolicy: this.#policy.metaState(
        this.#session.detailSessionSelected,
        this.#session.detailSessionSampleRate,
      ),
    });
  }

  #captureContext(touch = false): RuntimeContextSnapshot {
    if (touch && this.#state === "active") this.#touch();
    return this.#pipeline.captureContext();
  }

  #viewSessionDeps(): ViewSessionRotationDeps {
    return {
      session: this.#session,
      pageViewIntegrationEnabled: this.#options.integrations.pageView,
      isActive: () => this.#state === "active",
      flush: () => this.flush(),
      bumpContextRevision: () => {
        this.#contextRevision += 1;
      },
      onSessionRotated: () => {
        const snapshot = this.#snapshot();
        this.#pluginHost.notifySessionChange(snapshot);
        this.#events.emit("session-change", snapshot);
      },
      commitCallbacks: {
        notifyCapture: (e, r) => this.#events.notifyCapture(e, r),
        settleExposure: () => this.#exposureCollector?.settle(),
        resumeExposure: () => this.#exposureCollector?.resume(),
        restartBlankScreen: () => this.#restartBlankScreen(),
        ...(this.#options.hooks.resolvePageIdentity
          ? { resolvePageIdentity: this.#options.hooks.resolvePageIdentity }
          : {}),
        warn: (code, msg) => this.#events.warn(code, msg),
        captureContext: () => this.#captureContext(),
        enqueue: (e, a, t, c) => this.#enqueue(e, a, t, c),
        breadcrumbs: this.#breadcrumbs,
        isOptedOut: () => this.#optedOut,
        onCommitted: () => {
          const snapshot = this.#snapshot();
          this.#pluginHost.notifyViewChange(snapshot);
          this.#notifyCollectionStateChange();
          this.#events.emit("view-change", snapshot);
        },
      },
    };
  }

  #changeView(
    url?: string,
    route?: string,
    referrer?: string,
    attributes?: JsonObject,
    transition: PendingNavigation["transition"] = {},
    explicitPageIdentity?: ExplicitPageIdentityInput,
  ): CommandResult {
    return this.#views.changeView(
      this.#viewSessionDeps(),
      url,
      route,
      referrer,
      attributes,
      transition,
      explicitPageIdentity,
    );
  }

  #rotateSession(
    now = Date.now(),
    pendingNavigation?: PendingNavigation,
    onBeforeNewSession?: () => void,
  ): CommandResult | undefined {
    return this.#views.rotateSession(this.#viewSessionDeps(), now, pendingNavigation, onBeforeNewSession);
  }

  track(name: string, data: JsonObject = {}, options: Readonly<{ attributes?: JsonObject }> = {}): CommandResult {
    const candidate = buildTrackCandidate(name, data, options);
    return candidate
      ? this.#enqueue(candidate)
      : this.#events.notifyCapture({ type: "custom", name: String(name) }, { status: "rejected", reason: "invalid_input" });
  }

  reportError(
    error: unknown,
    options: Readonly<{
      severity?: "warning" | "error" | "fatal";
      attributes?: JsonObject;
      fingerprint?: readonly string[];
    }> = {},
  ): CommandResult {
    const candidate = buildReportErrorCandidate(error, options);
    return candidate
      ? this.#enqueueError(candidate)
      : this.#events.notifyCapture({ type: "error", name: "handled" }, { status: "rejected", reason: "invalid_input" });
  }

  addBreadcrumb(input: BreadcrumbInput): void {
    if (this.#state !== "active" || this.#optedOut) return;
    try {
      this.#breadcrumbs.push(input);
    } catch {
      // Isolated.
    }
  }

  reportMetric(
    name: string,
    value: number,
    options: Readonly<{ unit?: string; attributes?: JsonObject }> = {},
  ): CommandResult {
    const candidate = buildReportMetricCandidate(name, value, options);
    return candidate
      ? this.#enqueue(candidate)
      : this.#events.notifyCapture({ type: "performance", name: "custom_metric" }, { status: "rejected", reason: "invalid_input" });
  }

  reportPageView(
    options: Readonly<{
      url?: string;
      route?: string;
      key?: string;
      name?: string;
      referrer?: string;
      attributes?: JsonObject;
    }> = {},
  ): CommandResult {
    const parsed = parseReportPageViewOptions(options);
    if (!parsed) {
      return this.#events.notifyCapture(
        { type: "view", name: "page_view" },
        { status: "rejected", reason: "invalid_input" },
      );
    }
    const explicitPageIdentity: ExplicitPageIdentityInput | undefined =
      parsed.key !== undefined || parsed.name !== undefined
        ? {
            ...(parsed.key !== undefined ? { key: parsed.key } : {}),
            ...(parsed.name !== undefined ? { name: parsed.name } : {}),
          }
        : undefined;
    return this.#changeView(
      parsed.url,
      parsed.route,
      parsed.referrer,
      parsed.attributes,
      {},
      explicitPageIdentity,
    );
  }

  setUser(user: Readonly<{ id: string; name?: string }> | null): CommandResult {
    if (this.#state !== "active") return { status: "rejected", reason: "client_destroyed" };
    const parsed = parseSetUserInput(user);
    if (!parsed) return { status: "rejected", reason: "invalid_input" };
    const nextUserId = parsed.id ?? undefined;
    if (
      classifyUserTransition(this.#userId, nextUserId).shouldRotateSession ||
      (nextUserId !== undefined && this.#session.belongsToOtherUser(nextUserId))
    ) {
      this.#rotateSession(Date.now(), undefined, () => {
        this.#userId = nextUserId;
        this.#userName = parsed.name;
        this.#session.setUser(nextUserId);
        this.#breadcrumbs.clear();
        this.#errorRateLimiter.reset();
      });
      this.#session.broadcastAuthRotate();
      return { status: "accepted" };
    }
    void this.flush();
    this.#contextRevision += 1;
    this.#userId = nextUserId;
    this.#userName = parsed.name;
    if (nextUserId !== undefined) this.#session.setUser(nextUserId);
    return { status: "accepted" };
  }

  clearUser(): CommandResult {
    return this.setUser(null);
  }

  optOut(): void {
    if (this.#state !== "active" || this.#optedOut) return;
    this.#optedOut = true;
    this.#session.setOptedOut(true);
    this.#breadcrumbs.clear();
    this.#pipeline.discard();
    this.#errorAttachments.releaseOnPageHide();
    this.#notifyCollectionStateChange();
  }

  optIn(): void {
    if (this.#state !== "active" || !this.#optedOut) return;
    this.#breadcrumbs.clear();
    this.#optedOut = false;
    this.#clientId = createClientId();
    this.#policy.reloadFromCache();
    this.#session.setOptedOut(false, Date.now());
    this.#contextRevision += 1;
    this.#notifyCollectionStateChange();
    this.#views.reportUnrecordedView(this.#viewSessionDeps());
  }

  isOptedOut(): boolean {
    return this.#optedOut;
  }

  setTags(tags: Readonly<Record<string, JsonObject[string] | null | undefined>>): CommandResult {
    if (this.#state !== "active") return { status: "rejected", reason: "client_destroyed" };
    const merged = mergeBrowserTags(this.#tags, tags);
    if (!merged) return { status: "rejected", reason: "invalid_input" };
    void this.flush();
    this.#contextRevision += 1;
    this.#tags = merged;
    return { status: "accepted" };
  }

  resetSession(): CommandResult {
    if (this.#state !== "active") return { status: "rejected", reason: "client_destroyed" };
    this.#rotateSession();
    return { status: "accepted" };
  }

  #guardActive(run: () => CommandResult | undefined): CommandResult {
    if (this.#state !== "active") return { status: "rejected", reason: "client_destroyed" };
    return run() ?? { status: "rejected", reason: "invalid_input" };
  }

  clickRegister(element: Element, options: ClickRegistrationOptions): CommandResult {
    return this.#guardActive(() => this.#clickCollector?.register(element, options));
  }

  clickUnregister(element: Element): CommandResult {
    return this.#guardActive(() => this.#clickCollector?.unregister(element));
  }

  clickClear(): CommandResult {
    return this.#guardActive(() => this.#clickCollector?.clear());
  }

  exposureObserve(element: Element, options: ExposureOptions): CommandResult {
    return this.#guardActive(() => this.#exposureCollector?.observe(element, options));
  }

  exposureUnobserve(element: Element): CommandResult {
    return this.#guardActive(() => this.#exposureCollector?.unobserve(element));
  }

  exposureClear(): CommandResult {
    return this.#guardActive(() => this.#exposureCollector?.clear());
  }

  async flush(): Promise<void> {
    if (this.#state === "destroyed" || this.#optedOut) return;
    await this.#errorAttachments.drain(5_500);
    await this.#pipeline.flush();
  }

  getContext(): ClientContextSnapshot {
    return this.#snapshot();
  }

  getStatus() {
    return Object.freeze({
      state: this.#state,
      queueEvents: this.#pipeline.size,
      queueBytes: this.#pipeline.bytes,
      droppedEvents: this.#pipeline.dropped,
      pageEndBeacon: this.#views.pageEndBeacon,
    });
  }

  getDiagnostics() {
    return this.#events.diagnosticsSnapshot();
  }

  on<K extends LocalEventName>(name: K, listener: (payload: LocalEventMap[K]) => void): () => void {
    return this.#events.on(name, listener);
  }

  off<K extends LocalEventName>(name: K, listener: (payload: LocalEventMap[K]) => void): void {
    this.#events.off(name, listener);
  }

  use(plugin: TraceraPlugin): PluginUseResult {
    return this.#pluginHost.use(plugin, {
      isActive: () => this.#state === "active",
      report: (event) => this.#enqueue(event),
      flush: () => this.flush(),
      setSignal: (pluginName, payload, options) => this.#pipeline.setSignal(pluginName, payload, options),
      removeSignal: (pluginName) => this.#pipeline.removeSignal(pluginName),
      getContext: () => this.#snapshot(),
      getCollectionState: () => {
        this.#policy.refreshExpired();
        return this.#policy.collectionState(this.#optedOut, currentPageUrl());
      },
      registerErrorAttachmentProvider: (provider) => this.#errorAttachments.registerProvider(provider),
      warn: (code, msg) => this.#events.warn(code, msg),
    });
  }

  destroy(): Promise<void> {
    if (this.#destroyPromise) return this.#destroyPromise;
    this.#destroyPromise = this.#destroyInternal();
    return this.#destroyPromise;
  }

  async #destroyInternal(): Promise<void> {
    const deadline = Date.now() + 15_000;
    const remaining = () => Math.max(1, deadline - Date.now());
    this.#state = "destroying";
    this.#events.emit("status", { state: "destroying" });
    this.#exposureCollector?.clear(true);
    if (this.#views.lastReportedUrl) {
      this.#views.finishView("destroy", (e, a, t, c) => this.#enqueue(e, a, t, c), true);
    }
    this.#pluginHost.runDestroyListeners((code, msg) => this.#events.warn(code, msg));
    this.#pluginHost.disposeAll();
    runCleanups(this.#cleanups, (error) => this.#events.warn("CLEANUP_FAILED", safeMessage(error)));
    // Global patches and listeners are gone at this point, so a framework may
    // safely create a replacement client while this instance finishes its
    // bounded, patch-free final delivery.
    if (activeClient === this) activeClient = null;
    await this.#errorAttachments.drain(Math.min(5_500, remaining()));
    if (!this.#optedOut) {
      await this.#pipeline.flush({ budgetMs: remaining() }).catch(() => null);
    }
    this.#pipeline.close();
    this.#state = "destroyed";
    this.#events.emit("status", { state: "destroyed" });
    this.#events.clearAll();
  }
}

export function createBrowserClient(options: TraceraOptions): TraceraClient {
  if (activeClient && activeClient.getStatus().state !== "destroyed") {
    throw new TraceraConfigError("only one active Tracera browser client is allowed per JavaScript realm");
  }
  const client = new BrowserClient(options);
  activeClient = client;
  return client;
}
