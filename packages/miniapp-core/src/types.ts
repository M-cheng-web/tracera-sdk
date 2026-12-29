import type {
  BeforeEvent,
  BreadcrumbInput,
  CheckRequest,
  CollectionOptions,
  CommandResult,
  DiagnosticRegistry,
  DiagnosticsSnapshot,
  ResolvePageIdentity,
  ResolveRequestHeaders,
  RuntimeContextSnapshot,
} from "@tracera/internal-core";
export type {
  BeforeEvent,
  BreadcrumbInput,
  CheckRequest,
  CollectionOptions,
  CommandResult,
  DiagnosticsSnapshot,
  ResolvePageIdentity,
  ResolveRequestHeaders,
};
import type {
  ApplicationPageIdentity,
  AppStartKind,
  CollectMetaV2,
  CollectRequestV2,
  HttpTransportState,
  JsonObject,
  RuntimePlatform,
} from "@tracera/protocol";

export type MiniAppRequestResult = Readonly<{
  statusCode?: number;
  data?: unknown;
  header?: Record<string, string>;
  errMsg?: string;
}>;

export type MiniAppRequestTask = Readonly<{
  abort?: () => void;
  onHeadersReceived?: (...args: unknown[]) => unknown;
  offHeadersReceived?: (...args: unknown[]) => unknown;
  onChunkReceived?: (...args: unknown[]) => unknown;
  offChunkReceived?: (...args: unknown[]) => unknown;
}>;

export type MiniAppRequestReturn =
  | MiniAppRequestTask
  | Promise<unknown>
  | (Promise<unknown> & MiniAppRequestTask)
  | void;

export type MiniAppRequest = (
  options: Record<string, unknown>,
) => MiniAppRequestReturn;

export type RequestInstrumentationState =
  | "patched"
  | "readonly_host"
  | "disabled";

export type MiniAppAdapter = Readonly<{
  runtime: object;
  runtimePlatform: Extract<
    RuntimePlatform,
    "wechat_miniapp" | "wechat_minigame"
  >;
  framework: "wechat-miniapp" | "wechat-minigame";
  request: MiniAppRequest;
  getStorage?: (key: string) => unknown;
  setStorage?: (key: string, value: string) => void;
  systemMeta?: () => Partial<
    Pick<
      CollectMetaV2,
      | "deviceType"
      | "deviceModel"
      | "os"
      | "networkType"
      | "screenWidth"
      | "screenHeight"
    >
  >;
}>;

export type MiniAppCoreOptions = Readonly<{
  adapter: MiniAppAdapter;
  serverUrl: string;
  accessKey?: string;
  authentication?: "tracera" | "custom";
  environment?: string;
  appVersion?: string;
  user?: Readonly<{ id?: string; name?: string }>;
  session?: Readonly<{ idleTimeoutMs?: number; scope?: string }>;
  tags?: JsonObject;
  collection?: CollectionOptions;
  batch?: Readonly<{ maxEvents?: number; flushIntervalMs?: number }>;
  requestExtensions?: JsonObject;
  hooks?: Readonly<{
    resolvePageIdentity?: ResolvePageIdentity;
    checkRequest?: CheckRequest;
    beforeEvent?: BeforeEvent;
    resolveRequestHeaders?: ResolveRequestHeaders;
  }>;
  observers?: Readonly<{
    onReport?: (request: Readonly<CollectRequestV2>) => void;
    onSessionChange?: () => void;
  }>;
  debug?: boolean;
  optOut?: boolean;
}>;

export type MiniAppCoreClient = Readonly<{
  appStart(kind?: AppStartKind, occurredAt?: number): CommandResult;
  appStartPerformance(
    kind: AppStartKind,
    durationMs: number,
    occurredAt?: number,
  ): CommandResult;
  appForeground(reason?: string, occurredAt?: number): CommandResult;
  appBackground(reason?: string, occurredAt?: number): CommandResult;
  pageShow(
    route: string,
    occurredAt?: number,
    attributes?: JsonObject,
    pageIdentity?: Readonly<{ key?: string; name?: string }>,
  ): CommandResult;
  pageHide(
    reason?: "navigation" | "pagehide" | "session_reset" | "destroy",
    occurredAt?: number,
  ): CommandResult;
  pageRender(
    route: string,
    durationMs: number,
    occurredAt?: number,
  ): CommandResult;
  track(
    name: string,
    data?: JsonObject,
    attributes?: JsonObject,
  ): CommandResult;
  reportError(
    error: unknown,
    attributes?: JsonObject,
    severity?: "warning" | "error" | "fatal",
    fingerprint?: readonly string[],
  ): CommandResult;
  addBreadcrumb(input: BreadcrumbInput): void;
  reportJavaScriptError(
    error: unknown,
    attributes?: JsonObject,
    severity?: "warning" | "error" | "fatal",
  ): CommandResult;
  reportUnhandledRejection(error: unknown): CommandResult;
  reportMetric(
    name: string,
    value: number,
    unit?: string,
    attributes?: JsonObject,
  ): CommandResult;
  captureHttp(
    input: Readonly<{
      url: string;
      method?: string;
      status?: number | null;
      durationMs: number;
      transportState: HttpTransportState;
      occurredAt?: number;
      outcome?: "success" | "failure";
      outcomeSource?:
        | "sdk_default"
        | "sdk_default_after_hook_failure"
        | "check_request";
      outcomeMessage?: string;
      requestId?: string;
      traceId?: string;
      responseSize?: number;
      context?: RuntimeContextSnapshot;
      allowedAtStart?: boolean;
    }>,
  ): CommandResult;
  shouldCaptureHttp(url: string): boolean;
  captureContext(): RuntimeContextSnapshot;
  contextSnapshot(): Readonly<{
    clientId: string;
    sessionId: string;
    userId?: string;
    userName?: string;
    viewId?: string;
    route?: string;
    pageIdentity?: ApplicationPageIdentity;
    environment?: string;
    appVersion?: string;
  }>;
  resetSession(): CommandResult;
  setUser(user: Readonly<{ id: string; name?: string }> | null): void;
  clearUser(): void;
  optOut(): void;
  optIn(): void;
  isOptedOut(): boolean;
  setTags(
    tags: Readonly<Record<string, JsonObject[string] | null | undefined>>,
  ): void;
  updateSystemMeta(
    meta: Partial<
      Pick<
        CollectMetaV2,
        | "deviceType"
        | "deviceModel"
        | "os"
        | "networkType"
        | "screenWidth"
        | "screenHeight"
      >
    >,
  ): void;
  flush(budgetMs?: number): Promise<void>;
  diagnostics(): ReturnType<DiagnosticRegistry["snapshot"]>;
  recordDiagnostic(
    code: string,
    message?: string,
  ): Readonly<{ code: string; message?: string }>;
  status(): Readonly<{
    state: "active" | "destroyed";
    queueEvents: number;
    queueBytes: number;
    droppedEvents: number;
    requestInstrumentation: RequestInstrumentationState;
  }>;
  setRequestInstrumentation?(state: RequestInstrumentationState): void;
  destroy(): Promise<void>;
}>;

export type MiniAppHostApi = Readonly<{
  request: MiniAppRequest;
  onError?: (listener: (error: unknown) => void) => void;
  offError?: (listener: (error: unknown) => void) => void;
  onUnhandledRejection?: (
    listener: (event: { reason?: unknown }) => void,
  ) => void;
  offUnhandledRejection?: (
    listener: (event: { reason?: unknown }) => void,
  ) => void;
  onMemoryWarning?: (
    listener: (result?: Readonly<{ level?: unknown }>) => void,
  ) => void;
  offMemoryWarning?: (
    listener: (result?: Readonly<{ level?: unknown }>) => void,
  ) => void;
  getNetworkType?: (
    options: Readonly<{
      success?: (
        result: Readonly<{ networkType?: unknown; isConnected?: unknown }>,
      ) => void;
      fail?: (result: unknown) => void;
      complete?: (result: unknown) => void;
    }>,
  ) => unknown;
  onNetworkStatusChange?: (
    listener: (
      result: Readonly<{ networkType?: unknown; isConnected?: unknown }>,
    ) => void,
  ) => void;
  offNetworkStatusChange?: (
    listener: (
      result: Readonly<{ networkType?: unknown; isConnected?: unknown }>,
    ) => void,
  ) => void;
  getPerformance?: () => Readonly<{
    getEntries?: () => unknown;
    getEntriesByType?: (entryType: string) => unknown;
    createObserver?: (callback: (entries: unknown) => void) => Readonly<{
      observe(options: Readonly<{ entryTypes: string[] }>): void;
      disconnect(): void;
    }>;
  }>;
}>;

export type MiniAppGlobalHooks = {
  App?: (definition: Record<string, unknown>) => unknown;
  Page?: (definition: Record<string, unknown>) => unknown;
  Component?: (definition: Record<string, unknown>) => unknown;
  Behavior?: (definition: Record<string, unknown>) => unknown;
};

export type MiniAppIntegrationHandle = Readonly<{
  restore: () => void;
  wrapRequest: <T extends MiniAppRequest>(requestFn: T) => T;
  requestInstrumentation: RequestInstrumentationState;
}>;
