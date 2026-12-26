import {
  BACKGROUND_FLUSH_BUDGET_MS,
  TRACERA_RUNTIME_PLATFORM,
  createMiniAppCore,
  installMiniAppIntegrations,
  stripControlChars,
  type BreadcrumbInput,
  type CommandResult,
  type DiagnosticsSnapshot,
  type MiniAppCoreClient,
  type MiniAppCoreOptions,
  type MiniAppGlobalHooks,
  type MiniAppHostApi,
  type MiniAppIntegrationHandle,
  type MiniAppRequest,
  type MiniAppRequestResult,
  type MiniAppRequestReturn,
  type MiniAppRequestTask,
  type RequestInstrumentationState,
} from "@tracera/miniapp-core";
import type {
  ApplicationPageIdentity,
  CollectMetaV2,
  JsonObject,
} from "@tracera/protocol";

export type WeChatMiniAppApi = MiniAppHostApi &
  Readonly<{
    getStorageSync?(key: string): unknown;
    setStorageSync?(key: string, value: string): void;
    getDeviceInfo?(): Record<string, unknown>;
    getWindowInfo?(): Record<string, unknown>;
    getAccountInfoSync?(): Readonly<{
      miniProgram?: Readonly<{ version?: string; envVersion?: string }>;
    }>;
    onLazyLoadError?(listener: (event?: Record<string, unknown>) => void): void;
    offLazyLoadError?(listener: (event?: Record<string, unknown>) => void): void;
    onPageNotFound?(listener: (event?: Record<string, unknown>) => void): void;
    offPageNotFound?(listener: (event?: Record<string, unknown>) => void): void;
    onShow?(listener: (options?: unknown) => void): void;
    offShow?(listener: (options?: unknown) => void): void;
    onHide?(listener: () => void): void;
    offHide?(listener: () => void): void;
  }>;

export type WeChatMiniAppOptions = Omit<MiniAppCoreOptions, "adapter" | "observers"> &
  Readonly<{
    wx?: WeChatMiniAppApi;
    globals?: MiniAppGlobalHooks;
    integrations?: Readonly<{
      lifecycle?: boolean;
      pages?: boolean;
      http?: boolean;
      errors?: boolean;
      memoryWarning?: boolean;
      networkStatus?: boolean;
      performance?: boolean;
    }>;
  }>;

export type WeChatMiniGameOptions = Omit<WeChatMiniAppOptions, "globals" | "integrations"> &
  Readonly<{
    integrations?: Readonly<{
      http?: boolean;
      errors?: boolean;
      memoryWarning?: boolean;
      networkStatus?: boolean;
      performance?: boolean;
    }>;
  }>;

export type WeChatMiniAppContextSnapshot = Readonly<{
  clientId: string;
  sessionId: string;
  viewId?: string;
  route?: string;
  pageIdentity?: ApplicationPageIdentity;
  userId?: string;
  userName?: string;
  environment?: string;
  appVersion?: string;
}>;

export type WeChatClientStatus = Readonly<{
  state: "active" | "destroyed";
  queueEvents: number;
  queueBytes: number;
  droppedEvents: number;
  requestInstrumentation: RequestInstrumentationState;
}>;

export interface WeChatMiniGameClient {
  track(
    name: string,
    data?: JsonObject,
    options?: Readonly<{ attributes?: JsonObject }>,
  ): CommandResult;
  reportError(
    error: unknown,
    options?: Readonly<{
      severity?: "warning" | "error" | "fatal";
      attributes?: JsonObject;
      fingerprint?: readonly string[];
    }>,
  ): CommandResult;
  addBreadcrumb(input: BreadcrumbInput): void;
  reportMetric(
    name: string,
    value: number,
    options?: Readonly<{ unit?: string; attributes?: JsonObject }>,
  ): CommandResult;
  reportAppStartPerformance(
    kind: "cold" | "warm" | "unknown",
    durationMs: number,
  ): CommandResult;
  setUser(user: Readonly<{ id: string; name?: string }> | null): CommandResult;
  clearUser(): CommandResult;
  optOut(): void;
  optIn(): void;
  isOptedOut(): boolean;
  setTags(
    tags: Readonly<Record<string, JsonObject[string] | null | undefined>>,
  ): CommandResult;
  resetSession(): CommandResult;
  flush(budgetMs?: number): Promise<void>;
  onAppLaunch(kind?: "cold" | "warm"): CommandResult;
  onAppShow(): CommandResult;
  onAppHide(): Promise<void>;
  wrapRequest<T extends MiniAppRequest>(requestFn: T): T;
  getContext(): WeChatMiniAppContextSnapshot;
  getStatus(): WeChatClientStatus;
  getDiagnostics(): DiagnosticsSnapshot;
  destroy(): Promise<void>;
}

export interface WeChatMiniAppClient extends WeChatMiniGameClient {
  reportPageView(
    options: Readonly<{
      route: string;
      key?: string;
      name?: string;
      attributes?: JsonObject;
    }>,
  ): CommandResult;
  onPageHide(
    reason?: "pagehide" | "navigation" | "destroy",
  ): CommandResult;
  reportPageRender(route: string, durationMs: number): CommandResult;
}

function systemMeta(api: WeChatMiniAppApi): Partial<CollectMetaV2> {
  let deviceInfo: Record<string, unknown> = {};
  let windowInfo: Record<string, unknown> = {};
  if (typeof api.getDeviceInfo === "function") {
    try {
      const raw = api.getDeviceInfo();
      if (raw && typeof raw === "object") deviceInfo = raw;
    } catch {
      deviceInfo = {};
    }
  }
  if (typeof api.getWindowInfo === "function") {
    try {
      const raw = api.getWindowInfo();
      if (raw && typeof raw === "object") windowInfo = raw;
    } catch {
      windowInfo = {};
    }
  }
  const readStr = (
    source: Record<string, unknown>,
    key: string,
    maximum = 120,
  ) => {
    const value = source[key];
    if (typeof value !== "string") return undefined;
    const cleaned = stripControlChars(value).trim();
    return cleaned ? cleaned.slice(0, maximum) : undefined;
  };
  const width = Number(windowInfo.screenWidth);
  const height = Number(windowInfo.screenHeight);
  const deviceType = readStr(deviceInfo, "platform");
  const deviceModel = readStr(deviceInfo, "model");
  const os = readStr(deviceInfo, "system");
  return {
    ...(deviceType ? { deviceType } : {}),
    ...(deviceModel ? { deviceModel } : {}),
    ...(os ? { os } : {}),
    ...(Number.isFinite(width) && width > 0
      ? { screenWidth: Math.max(0, Math.round(width)) }
      : {}),
    ...(Number.isFinite(height) && height > 0
      ? { screenHeight: Math.max(0, Math.round(height)) }
      : {}),
  };
}

function resolveWeChatAppVersion(
  explicit: string | undefined,
  api: WeChatMiniAppApi,
): string | undefined {
  if (explicit) return explicit;
  if (typeof api.getAccountInfoSync !== "function") return undefined;
  try {
    const version = api.getAccountInfoSync()?.miniProgram?.version;
    if (typeof version !== "string") return undefined;
    const cleaned = stripControlChars(version).trim();
    return cleaned ? cleaned.slice(0, 128) : undefined;
  } catch {
    return undefined;
  }
}

function createBaseWeChatFacade(
  core: MiniAppCoreClient,
  integrations: MiniAppIntegrationHandle,
  destroyImpl: () => Promise<void>,
): WeChatMiniGameClient {
  return {
    track(name, data = {}, eventOptions = {}) {
      const opts =
        eventOptions && typeof eventOptions === "object" ? eventOptions : {};
      return core.track(name, data, opts.attributes);
    },
    reportError(error, eventOptions = {}) {
      const opts =
        eventOptions && typeof eventOptions === "object" ? eventOptions : {};
      return core.reportError(
        error,
        opts.attributes,
        opts.severity,
        opts.fingerprint,
      );
    },
    addBreadcrumb(input) {
      core.addBreadcrumb(input);
    },
    reportMetric(name, value, eventOptions = {}) {
      const opts =
        eventOptions && typeof eventOptions === "object" ? eventOptions : {};
      return core.reportMetric(
        name,
        value,
        opts.unit,
        opts.attributes,
      );
    },
    reportAppStartPerformance(kind, durationMs) {
      return core.appStartPerformance(kind, durationMs);
    },
    setUser(user) {
      if (core.status().state === "destroyed") {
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
      if (core.status().state === "destroyed") {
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
      if (core.status().state === "destroyed") {
        return { status: "rejected", reason: "client_destroyed" };
      }
      try {
        core.setTags(tags);
        return { status: "accepted" };
      } catch {
        return { status: "rejected", reason: "invalid_input" };
      }
    },
    resetSession: () => core.resetSession(),
    flush: (budgetMs) => core.flush(budgetMs),
    onAppLaunch: (kind = "cold") => core.appStart(kind),
    onAppShow: () => core.appForeground("app_show"),
    async onAppHide() {
      core.appBackground("app_hide");
      await core.flush(BACKGROUND_FLUSH_BUDGET_MS);
    },
    wrapRequest: <T extends MiniAppRequest>(requestFn: T): T =>
      integrations.wrapRequest(requestFn),
    getContext: () => core.contextSnapshot(),
    getStatus: () => core.status(),
    getDiagnostics: () => core.diagnostics(),
    destroy: destroyImpl,
  };
}

export function wrapRequest<T extends MiniAppRequest>(
  client: WeChatMiniAppClient | WeChatMiniGameClient,
  requestFn: T,
): T {
  return client.wrapRequest(requestFn);
}

export function createTraceraWeChatMiniApp(
  options: WeChatMiniAppOptions,
): WeChatMiniAppClient {
  const host = globalThis as typeof globalThis & {
    wx?: WeChatMiniAppApi;
    App?: MiniAppGlobalHooks["App"];
    Page?: MiniAppGlobalHooks["Page"];
    Component?: MiniAppGlobalHooks["Component"];
    Behavior?: MiniAppGlobalHooks["Behavior"];
  };
  const api = options.wx ?? host.wx;
  if (!api || typeof api.request !== "function") {
    throw new TypeError("WeChat wx runtime is required");
  }
  // Always capture the raw unwrapped wx.request BEFORE installing instrumentation
  // so Tracera's own self-reporting transport bypasses host request wrappers.
  const rawRequest = api.request.bind(api);
  const globals = (options.globals ?? host) as MiniAppGlobalHooks;
  const resolvedAppVersion = resolveWeChatAppVersion(options.appVersion, api);
  const client = createMiniAppCore({
    ...options,
    ...(resolvedAppVersion ? { appVersion: resolvedAppVersion } : {}),
    adapter: {
      runtime: api,
      runtimePlatform: TRACERA_RUNTIME_PLATFORM.WECHAT_MINIAPP,
      framework: "wechat-miniapp",
      request: (requestOptions) => rawRequest(requestOptions),
      getStorage: (key) =>
        typeof api.getStorageSync === "function"
          ? api.getStorageSync(key)
          : undefined,
      setStorage: (key, value) => {
        if (typeof api.setStorageSync === "function") {
          api.setStorageSync(key, value);
        }
      },
      systemMeta: () => systemMeta(api),
    },
  });
  let integrations: MiniAppIntegrationHandle;
  try {
    integrations = installMiniAppIntegrations({
      client,
      api,
      globals,
      ...(options.hooks?.checkRequest
        ? { checkRequest: options.hooks.checkRequest }
        : {}),
      ...(options.integrations ? { integrations: options.integrations } : {}),
    });
  } catch (error) {
    void client.destroy().catch(() => undefined);
    throw error;
  }
  let destroyed = false;
  const extraCleanups: Array<() => void> = [];
  if (options.integrations?.errors ?? true) {
    if (typeof api.onLazyLoadError === "function") {
      const onLazyLoadError = (event?: Record<string, unknown>) => {
        if (destroyed) return;
        const err = new Error(
          typeof event?.errMsg === "string" && event.errMsg.trim()
            ? event.errMsg.trim()
            : "WeChat subpackage/component lazy load failed",
        );
        err.name = "MiniProgramLazyLoadError";
        delete err.stack;
        client.reportError(
          err,
          {
            source: "wx.onLazyLoadError",
            ...(typeof event?.type === "string"
              ? { loadType: event.type.slice(0, 80) }
              : {}),
            ...(typeof event?.subpackage === "string"
              ? { subpackage: event.subpackage.slice(0, 120) }
              : {}),
          },
          "error",
        );
      };
      try {
        api.onLazyLoadError(onLazyLoadError);
        extraCleanups.push(() => {
          if (typeof api.offLazyLoadError === "function") {
            api.offLazyLoadError(onLazyLoadError);
          }
        });
      } catch (error) {
        client.recordDiagnostic(
          "LAZY_LOAD_ERROR_INTEGRATION_FAILED",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (typeof api.onPageNotFound === "function") {
      const onPageNotFound = (event?: Record<string, unknown>) => {
        if (destroyed) return;
        const missingPath =
          typeof event?.path === "string" ? event.path.slice(0, 240) : "";
        const err = new Error(
          missingPath
            ? `Page not found: ${missingPath}`
            : "MiniProgram page not found",
        );
        err.name = "MiniProgramPageNotFound";
        delete err.stack;
        client.reportError(
          err,
          {
            source: "wx.onPageNotFound",
            ...(missingPath ? { path: missingPath } : {}),
            ...(typeof event?.isEntryPage === "boolean"
              ? { isEntryPage: event.isEntryPage }
              : {}),
          },
          "warning",
        );
      };
      try {
        api.onPageNotFound(onPageNotFound);
        extraCleanups.push(() => {
          if (typeof api.offPageNotFound === "function") {
            api.offPageNotFound(onPageNotFound);
          }
        });
      } catch (error) {
        client.recordDiagnostic(
          "PAGE_NOT_FOUND_INTEGRATION_FAILED",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }
  const base = createBaseWeChatFacade(client, integrations, async () => {
    if (destroyed) return;
    destroyed = true;
    try {
      for (const cleanup of extraCleanups.splice(0).reverse()) {
        try {
          cleanup();
        } catch {
          // Isolated.
        }
      }
      integrations.restore();
    } finally {
      await client.destroy();
    }
  });
  const facade: WeChatMiniAppClient = {
    ...base,
    reportPageView(pageOptions) {
      if (!pageOptions || typeof pageOptions !== "object") {
        return { status: "rejected", reason: "invalid_input" };
      }
      const explicitPageIdentity =
        pageOptions.key !== undefined || pageOptions.name !== undefined
          ? {
              ...(pageOptions.key !== undefined ? { key: pageOptions.key } : {}),
              ...(pageOptions.name !== undefined ? { name: pageOptions.name } : {}),
            }
          : undefined;
      return client.pageShow(
        pageOptions.route,
        undefined,
        pageOptions.attributes,
        explicitPageIdentity,
      );
    },
    onPageHide(reason = "pagehide") {
      return client.pageHide(reason);
    },
    reportPageRender(route, durationMs) {
      return client.pageRender(route, durationMs);
    },
  };
  return Object.freeze(facade);
}

export function createTraceraWeChatMiniGame(
  options: WeChatMiniGameOptions,
): WeChatMiniGameClient {
  const host = globalThis as typeof globalThis & { wx?: WeChatMiniAppApi };
  const api = options.wx ?? host.wx;
  if (!api || typeof api.request !== "function") {
    throw new TypeError("WeChat wx runtime is required");
  }
  const rawRequest = api.request.bind(api);
  const resolvedAppVersion = resolveWeChatAppVersion(options.appVersion, api);
  const client = createMiniAppCore({
    ...options,
    ...(resolvedAppVersion ? { appVersion: resolvedAppVersion } : {}),
    adapter: {
      runtime: api,
      runtimePlatform: TRACERA_RUNTIME_PLATFORM.WECHAT_MINIGAME,
      framework: "wechat-minigame",
      request: (requestOptions) => rawRequest(requestOptions),
      getStorage: (key) =>
        typeof api.getStorageSync === "function"
          ? api.getStorageSync(key)
          : undefined,
      setStorage: (key, value) => {
        if (typeof api.setStorageSync === "function") {
          api.setStorageSync(key, value);
        }
      },
      systemMeta: () => systemMeta(api),
    },
  });
  let integrations: MiniAppIntegrationHandle;
  try {
    integrations = installMiniAppIntegrations({
      client,
      api,
      globals: {},
      ...(options.hooks?.checkRequest
        ? { checkRequest: options.hooks.checkRequest }
        : {}),
      integrations: {
        ...options.integrations,
        lifecycle: false,
        pages: false,
      },
    });
  } catch (error) {
    void client.destroy().catch(() => undefined);
    throw error;
  }
  let destroyed = false;
  const onShow = () => {
    if (destroyed) return;
    client.appForeground("host_show");
  };
  const onHide = () => {
    if (destroyed) return;
    client.appBackground("host_hide");
    void client.flush(BACKGROUND_FLUSH_BUDGET_MS);
  };
  const lifecycleCleanups: Array<() => void> = [];
  if (typeof api.onShow === "function") {
    try {
      api.onShow(onShow);
      lifecycleCleanups.push(() => {
        if (typeof api.offShow === "function") api.offShow(onShow);
      });
    } catch (error) {
      client.recordDiagnostic(
        "LIFECYCLE_INTEGRATION_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  if (typeof api.onHide === "function") {
    try {
      api.onHide(onHide);
      lifecycleCleanups.push(() => {
        if (typeof api.offHide === "function") api.offHide(onHide);
      });
    } catch (error) {
      client.recordDiagnostic(
        "LIFECYCLE_INTEGRATION_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  client.appStart("unknown");
  return Object.freeze(
    createBaseWeChatFacade(client, integrations, async () => {
      if (destroyed) return;
      destroyed = true;
      try {
        for (const cleanup of lifecycleCleanups.splice(0).reverse()) {
          try {
            cleanup();
          } catch (error) {
            client.recordDiagnostic(
              "INTEGRATION_CLEANUP_FAILED",
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        integrations.restore();
      } finally {
        await client.destroy();
      }
    }),
  );
}

export type {
  BreadcrumbInput,
  CommandResult,
  DiagnosticsSnapshot,
  MiniAppRequest,
  MiniAppRequestResult,
  MiniAppRequestReturn,
  MiniAppRequestTask,
  RequestInstrumentationState,
};
export {
  TRACERA_EVENT_CAPABILITY_PROFILE,
  TRACERA_EVENT_CAPABILITY_PROFILES,
  TRACERA_EVENT_NAME,
  TRACERA_EVENT_TYPE,
  type ApplicationPageIdentity,
  type CollectEventV2,
  type CollectRequestV2,
  type JsonObject,
  type MiniAppCollectEventV2,
  type MiniGameCollectEventV2,
} from "@tracera/protocol";
