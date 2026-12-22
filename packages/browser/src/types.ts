import type {
  ApplicationPageIdentity,
  ArtifactReferenceV2,
  CollectEventV2,
  JsonObject,
} from "@tracera/protocol";
import type {
  ResolvePageIdentity,
  BreadcrumbInput,
  CollectionOptions,
  LocalCollectionPolicy,
  BeforeEvent,
  CaptureNotice,
  CheckRequest,
  CheckRequestContext,
  CheckRequestResult,
  CommandResult,
  DiagnosticSummary,
  DiagnosticsSnapshot,
  PublicEventCandidate,
  ReportNotice,
  ResolveRequestHeaders,
  ResolveRequestHeadersContext,
  SdkRequestKind,
  SdkRequestMethod,
} from "@tracera/internal-core";

export type { CollectionOptions } from "@tracera/internal-core";

export type {
  BreadcrumbInput,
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
};

export type BeforeBeacon = (
  fields: Readonly<{
    accessKey?: string;
    extensions?: Readonly<JsonObject>;
  }>,
) => Readonly<{
  accessKey?: string;
  extensions?: JsonObject;
}> | null;

export type PerformanceOptions = Readonly<{
  navigation?: boolean;
  resource?: boolean;
  webVitals?: boolean;
}>;

export type ClickOptions = Readonly<{
  attribute?: string;
}>;

export type BlankScreenOptions = Readonly<{
  threshold?: number;
  intervalMs?: number;
  maxDurationMs?: number;
  points?: number;
}>;

type TraceraBaseOptions = Readonly<{
  serverUrl: string;
  environment?: string;
  appVersion?: string;
  user?: Readonly<{ id?: string; name?: string }>;
  session?: Readonly<{ idleTimeoutMs?: number; scope?: string }>;
  collection?: CollectionOptions;
  integrations?: Readonly<{
    pageView?: boolean;
    http?: boolean;
    errors?: boolean;
    performance?: boolean | PerformanceOptions;
    click?: boolean | ClickOptions;
    exposure?: boolean;
    blankScreen?: boolean | BlankScreenOptions;
  }>;
  batch?: Readonly<{
    maxEvents?: number;
    flushIntervalMs?: number;
  }>;
  requestExtensions?: JsonObject;
  hooks?: Readonly<{
    resolvePageIdentity?: ResolvePageIdentity;
    checkRequest?: CheckRequest;
    beforeEvent?: BeforeEvent;
    resolveRequestHeaders?: ResolveRequestHeaders;
    beforeBeacon?: BeforeBeacon;
  }>;
  tags?: JsonObject;
  optOut?: boolean;
  debug?: boolean;
}>;

export type TraceraOptions = TraceraBaseOptions &
  (
    | Readonly<{ authentication?: "tracera"; accessKey: string }>
    | Readonly<{ authentication: "custom"; accessKey?: string }>
  );

export type ResolvedTraceraOptions = Readonly<{
  serverUrl: string;
  authentication: "tracera" | "custom";
  accessKey?: string;
  environment?: string;
  appVersion?: string;
  userId?: string;
  userName?: string;
  idleTimeoutMs: number;
  sessionScope: string;
  collection: LocalCollectionPolicy;
  integrations: Readonly<{
    pageView: boolean;
    http: boolean;
    errors: boolean;
    performance: false | Required<PerformanceOptions>;
    click: false | Required<ClickOptions>;
    exposure: boolean;
    blankScreen: false | Required<BlankScreenOptions>;
  }>;
  batch: Readonly<{ maxEvents: number; flushIntervalMs: number }>;
  requestExtensions?: JsonObject;
  hooks: NonNullable<TraceraOptions["hooks"]>;
  tags: JsonObject;
  optOut: boolean;
  debug: boolean;
}>;

export type ClientContextSnapshot = Readonly<{
  clientId: string;
  sessionId: string;
  viewId: string;
  userId?: string;
  userName?: string;
  environment?: string;
  appVersion?: string;
  pageUrl?: string;
  route?: string;
  pageIdentity?: ApplicationPageIdentity;
}>;

export type PluginEventCandidate = PublicEventCandidate;

export type PluginCollectionState = Readonly<{
  pageAllowed: boolean;
  errorEnabled: boolean;
  policyRevision: number;
  recordScreenSampleRate?: number;
  recordScreenMaskTextSelector?: string;
  recordScreenBlockSelector?: string;
}>;

export type ErrorAttachmentProvider = (
  request: Readonly<{
    event: Readonly<CollectEventV2>;
    uploadRecordScreen: (
      content: Uint8Array,
      contentType?:
        | "application/json"
        | "application/gzip"
        | "application/x-ndjson",
    ) => Promise<ArtifactReferenceV2 | null>;
  }>,
) => Promise<ArtifactReferenceV2 | null>;

export type PluginContext = Readonly<{
  report: (event: PluginEventCandidate) => CommandResult;
  flush: () => Promise<void>;
  signal: (
    payload: JsonObject,
    options?: Readonly<{ repeat?: boolean }>,
  ) => CommandResult;
  getContext: () => ClientContextSnapshot;
  getCollectionState: () => PluginCollectionState;
  onCollectionStateChange: (
    listener: (state: PluginCollectionState) => void,
  ) => () => void;
  onViewChange: (listener: (context: ClientContextSnapshot) => void) => () => void;
  onSessionChange: (listener: (context: ClientContextSnapshot) => void) => () => void;
  onControl: (listener: (control: JsonObject) => void) => () => void;
  onDestroy: (listener: () => void) => () => void;
  artifacts: Readonly<{
    registerErrorAttachmentProvider: (
      provider: ErrorAttachmentProvider,
    ) => () => void;
  }>;
  warn: (code: string, message?: string) => void;
}>;

export interface TraceraPlugin {
  readonly name: string;
  readonly apiVersion: 1;
  setup(context: PluginContext): void | (() => void);
}

export type PluginUseResult =
  | Readonly<{ ok: true; dispose: () => void }>
  | Readonly<{
      ok: false;
      reason:
        | "invalid_plugin"
        | "api_version_unsupported"
        | "already_installed"
        | "setup_failed"
        | "client_destroyed";
    }>;

export type ExposureOptions = Readonly<{
  id: string;
  name?: string;
  threshold?: number;
  attributes?: JsonObject;
}>;

export type ClickRegistrationOptions = Readonly<{
  id: string;
  name?: string;
  attributes?: JsonObject;
}>;

export type LocalEventMap = Readonly<{
  status: Readonly<{ state: "active" | "destroying" | "destroyed" }>;
  diagnostic: Readonly<{ code: string; message?: string }>;
  capture: CaptureNotice;
  report: ReportNotice;
  "view-change": ClientContextSnapshot;
  "session-change": ClientContextSnapshot;
}>;

export type LocalEventName = keyof LocalEventMap;

export interface TraceraClient {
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
  reportPageView(options?: Readonly<{
    url?: string;
    route?: string;
    key?: string;
    name?: string;
    referrer?: string;
    attributes?: JsonObject;
  }>): CommandResult;
  setUser(user: Readonly<{ id: string; name?: string }> | null): CommandResult;
  clearUser(): CommandResult;
  optOut(): void;
  optIn(): void;
  isOptedOut(): boolean;
  setTags(tags: Readonly<Record<string, JsonObject[string] | null | undefined>>): CommandResult;
  resetSession(): CommandResult;
  clickRegister(element: Element, options: ClickRegistrationOptions): CommandResult;
  clickUnregister(element: Element): CommandResult;
  clickClear(): CommandResult;
  exposureObserve(element: Element, options: ExposureOptions): CommandResult;
  exposureUnobserve(element: Element): CommandResult;
  exposureClear(): CommandResult;
  flush(): Promise<void>;
  getContext(): ClientContextSnapshot;
  getStatus(): Readonly<{
    state: "active" | "destroying" | "destroyed";
    queueEvents: number;
    queueBytes: number;
    droppedEvents: number;
    pageEndBeacon:
      | "unsupported"
      | "not_attempted"
      | "queued_to_browser"
      | "rejected_by_browser"
      | "dropped_by_hook"
      | "failed";
  }>;
  getDiagnostics(): DiagnosticsSnapshot;
  on<K extends LocalEventName>(name: K, listener: (payload: LocalEventMap[K]) => void): () => void;
  off<K extends LocalEventName>(name: K, listener: (payload: LocalEventMap[K]) => void): void;
  use(plugin: TraceraPlugin): PluginUseResult;
  destroy(): Promise<void>;
}
