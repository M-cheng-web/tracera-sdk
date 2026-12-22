import type {
  BeforeEvent,
  BreadcrumbInput,
  CaptureNotice,
  CheckRequest,
  CommandResult,
  DiagnosticsSnapshot,
  ReportNotice,
  ResolveRequestHeaders,
  CollectionOptions,
} from "@tracera/internal-core";
import type { RequestInstrumentationState } from "@tracera/miniapp-core";
import type { ApplicationPageIdentity, JsonObject } from "@tracera/protocol";

export type UniRequestResult = Readonly<{
  statusCode?: number;
  data?: unknown;
  header?: Record<string, string>;
  errMsg?: string;
}>;

export type UniRequestTask = Readonly<{
  abort?: () => void;
  onHeadersReceived?: (...args: unknown[]) => unknown;
  offHeadersReceived?: (...args: unknown[]) => unknown;
  onChunkReceived?: (...args: unknown[]) => unknown;
  offChunkReceived?: (...args: unknown[]) => unknown;
}>;

export type UniRequestReturn =
  | UniRequestTask
  | Promise<unknown>
  | (Promise<unknown> & UniRequestTask)
  | void;

export type UniRequestFn = (
  options: Record<string, unknown>,
) => UniRequestReturn;

export type UniLike = Readonly<{
  request: UniRequestFn;
  getStorageSync?(key: string): unknown;
  setStorageSync?(key: string, value: unknown): void;
  getSystemInfoSync?(): Record<string, unknown>;
  onAppShow?(listener: () => void): void;
  offAppShow?(listener: () => void): void;
  onAppHide?(listener: () => void): void;
  offAppHide?(listener: () => void): void;
  onError?(listener: (error: unknown) => void): void;
  offError?(listener: (error: unknown) => void): void;
  onUnhandledRejection?(listener: (event: { reason?: unknown }) => void): void;
  offUnhandledRejection?(listener: (event: { reason?: unknown }) => void): void;
}>;

type UniAppBaseOptions = Readonly<{
  uni: UniLike;
  serverUrl: string;
  environment?: string;
  appVersion?: string;
  user?: Readonly<{ id?: string; name?: string }>;
  session?: Readonly<{ idleTimeoutMs?: number; scope?: string }>;
  collection?: CollectionOptions;
  integrations?: Readonly<{
    http?: boolean;
    lifecycle?: boolean;
    errors?: boolean;
  }>;
  tags?: JsonObject;
  batch?: Readonly<{ maxEvents?: number; flushIntervalMs?: number }>;
  requestExtensions?: JsonObject;
  hooks?: Readonly<{
    resolvePageIdentity?: import("@tracera/internal-core").ResolvePageIdentity;
    checkRequest?: CheckRequest;
    beforeEvent?: BeforeEvent;
    resolveRequestHeaders?: ResolveRequestHeaders;
  }>;
  debug?: boolean;
  optOut?: boolean;
}>;

export type UniAppOptions = UniAppBaseOptions &
  (
    | Readonly<{ authentication?: "tracera"; accessKey: string }>
    | Readonly<{ authentication: "custom"; accessKey?: string }>
  );

export type UniAppContextSnapshot = Readonly<{
  clientId: string;
  sessionId: string;
  viewId?: string;
  userId?: string;
  userName?: string;
  environment?: string;
  appVersion?: string;
  pageUrl?: string;
  route?: string;
  pageIdentity?: ApplicationPageIdentity;
}>;

export type UniAppLocalEventMap = Readonly<{
  status: Readonly<{ state: "active" | "destroying" | "destroyed" }>;
  diagnostic: Readonly<{ code: string; message?: string }>;
  capture: CaptureNotice;
  report: ReportNotice;
  "view-change": UniAppContextSnapshot;
  "session-change": UniAppContextSnapshot;
}>;

export type UniAppLocalEventName = keyof UniAppLocalEventMap;

export interface UniAppClient {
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
  reportPageView(options: Readonly<{
    route: string;
    key?: string;
    name?: string;
    attributes?: JsonObject;
  }>): CommandResult;
  reportAppStartPerformance(
    kind: "cold" | "warm" | "unknown",
    durationMs: number,
  ): CommandResult;
  reportPageRender(route: string, durationMs: number): CommandResult;
  setUser(user: Readonly<{ id: string; name?: string }> | null): CommandResult;
  clearUser(): CommandResult;
  optOut(): void;
  optIn(): void;
  isOptedOut(): boolean;
  setTags(
    tags: Readonly<Record<string, JsonObject[string] | null | undefined>>,
  ): CommandResult;
  resetSession(): CommandResult;
  flush(): Promise<void>;
  onAppLaunch(kind?: "cold" | "warm"): void;
  onAppHide(): Promise<void>;
  onAppShow(): void;
  onPageHide(reason?: "pagehide" | "navigation" | "destroy"): void;
  wrapRequest<T extends UniRequestFn>(requestFn: T): T;
  getContext(): UniAppContextSnapshot;
  getStatus(): Readonly<{
    state: "active" | "destroying" | "destroyed";
    queueEvents: number;
    queueBytes: number;
    droppedEvents: number;
    pageEndBeacon: "unsupported";
    requestInstrumentation: RequestInstrumentationState;
  }>;
  getDiagnostics(): DiagnosticsSnapshot;
  on<K extends UniAppLocalEventName>(
    name: K,
    listener: (payload: UniAppLocalEventMap[K]) => void,
  ): () => void;
  off<K extends UniAppLocalEventName>(
    name: K,
    listener: (payload: UniAppLocalEventMap[K]) => void,
  ): void;
  destroy(): Promise<void>;
}
