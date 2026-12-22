import type { EventType, TraceraEventCapabilityProfile } from "../event-catalog";
import type {
  ApplicationPageIdentity,
  AppStartKind,
  ArtifactReferenceV2,
  ErrorBreadcrumbV2,
  ErrorSeverity,
  HttpOutcome,
  HttpOutcomeSource,
  HttpTransportState,
  JsonObject,
  NativeBinaryImageV2,
  ViewEndReason,
} from "./common";

export type PageViewDataV2 = Readonly<{
  navigationType: string;
  referrer?: string;
}>;
export type PageEndReasonV2 =
  | "navigation"
  | "pagehide"
  | "bfcache"
  | "session_reset"
  | "destroy";
export type PageEndDataV2 = Readonly<{
  durationMs: number;
  reason: PageEndReasonV2;
}>;
export type AppLifecycleDataV2 = Readonly<{
  startKind?: AppStartKind;
  reason?: string;
}>;
export type ScreenViewDataV2 = Readonly<{
  screenName: string;
}>;
export type ScreenEndDataV2 = Readonly<{
  screenName: string;
  durationMs: number;
  reason: ViewEndReason;
}>;
export type ClickDataV2 = Readonly<{
  trackingId: string;
  trackingName: string;
  trackingIdSource: "explicit" | "registered";
  targetTag?: string;
  targetId?: string;
  targetPath?: string;
}>;
export type ExposureDataV2 = Readonly<{
  trackingId: string;
  trackingName: string;
  threshold: number;
  durationMs: number;
}>;
export type HttpDataV2 = Readonly<{
  url: string;
  method: string;
  status: number | null;
  durationMs: number;
  transportState: HttpTransportState;
  outcome: HttpOutcome;
  outcomeSource: HttpOutcomeSource;
  outcomeMessage?: string;
  requestId?: string;
  traceId?: string;
  responseSize?: number;
}>;
export type NavigationPerformanceDataV2 = Readonly<{
  durationMs: number;
  domParseMs: number;
}>;
export type ResourcePerformanceDataV2 = Readonly<{
  url: string;
  durationMs: number;
  initiatorType: string;
  transferSize: number;
}>;
export type WebVitalDataV2 = Readonly<{
  metricId: string;
  metricName: "FCP" | "LCP" | "CLS" | "INP" | "TTFB";
  value: number;
  unit: "ms" | "score";
}>;
export type CustomMetricDataV2 = Readonly<{
  metricName: string;
  value: number;
  unit?: string;
}>;
export type AppStartPerformanceDataV2 = Readonly<{
  startKind: AppStartKind;
  durationMs: number;
}>;
export type ScreenRenderPerformanceDataV2 = Readonly<{
  screenName: string;
  durationMs: number;
  milestone: "first_frame" | "interactive";
}>;
export type NativeFrameV2 = Readonly<{
  instructionAddress: string;
  imageId?: string;
  symbol?: string;
  file?: string;
  line?: number;
  column?: number;
  inApp?: boolean;
  imageAddress?: string;
  symbolAddress?: string;
}>;
export type NativeThreadV2 = Readonly<{
  id: string;
  name?: string;
  crashed?: boolean;
  stack?: string;
  frames?: readonly NativeFrameV2[];
}>;
export type NativeFailureDataV2 = Readonly<{
  severity: "fatal" | "error";
  errorName: string;
  message: string;
  mechanism: string;
  durationMs?: number;
  crashedThreadId?: string;
  crashReportId?: string;
  mappingId?: string;
  binaryImages?: readonly NativeBinaryImageV2[];
  threads: readonly NativeThreadV2[];
  fingerprint?: readonly string[];
  breadcrumbs?: readonly ErrorBreadcrumbV2[];
  exitReason?: string;
  exitStatus?: number;
  importance?: number;
  pssKb?: number;
  rssKb?: number;
}>;
export type JsErrorFrameV2 = Readonly<{
  file?: string;
  bundlePath?: string;
  functionName?: string;
  line?: number;
  column?: number;
  debugId?: string;
}>;
export type ErrorCauseV2 = Readonly<{
  errorName: string;
  message: string;
  stack?: string;
}>;
export type ErrorSourceLocationV2 = Readonly<{
  sourceUrl: string;
  line: number;
  column: number;
}>;
type OptionalErrorSourceLocationV2 =
  | ErrorSourceLocationV2
  | Readonly<{
      sourceUrl?: never;
      line?: never;
      column?: never;
    }>;
type ErrorWithStackDataV2 = Readonly<{
  severity: ErrorSeverity;
  errorName: string;
  message: string;
  stack?: string;
  bundlePath?: string;
  debugId?: string;
  frames?: readonly JsErrorFrameV2[];
  causes?: ErrorCauseV2[];
  fingerprint?: readonly string[];
  breadcrumbs?: readonly ErrorBreadcrumbV2[];
}> &
  OptionalErrorSourceLocationV2;
export type JavaScriptErrorDataV2 = ErrorWithStackDataV2;
export type UnhandledRejectionDataV2 = ErrorWithStackDataV2;
export type ConsoleErrorDataV2 = Readonly<{
  severity: ErrorSeverity;
  message: string;
  errorName?: string;
  stack?: string;
  bundlePath?: string;
  debugId?: string;
  frames?: readonly JsErrorFrameV2[];
  causes?: ErrorCauseV2[];
  fingerprint?: readonly string[];
  breadcrumbs?: readonly ErrorBreadcrumbV2[];
}> &
  OptionalErrorSourceLocationV2;
export type ResourceErrorDataV2 = Readonly<{
  severity: ErrorSeverity;
  tagName: string;
  sourceUrl?: string;
  fingerprint?: readonly string[];
  breadcrumbs?: readonly ErrorBreadcrumbV2[];
}>;
export type BlankScreenErrorDataV2 = Readonly<{
  severity: ErrorSeverity;
  emptyRatio: number;
  hits?: number;
  skeleton?: boolean;
  fingerprint?: readonly string[];
  breadcrumbs?: readonly ErrorBreadcrumbV2[];
}>;
export type HandledErrorDataV2 = ErrorWithStackDataV2;

type CollectEventBaseV2<
  TType extends EventType,
  TName extends string,
  TData,
> = Readonly<{
  eventId: string;
  timestamp: number;
  type: TType;
  name: TName;
  pageUrl?: string;
  pageIdentity?: ApplicationPageIdentity;
  viewId?: string;
  route?: string;
  data: TData;
  attributes?: JsonObject;
}>;

type ViewIdentityV2 = Readonly<
  { viewId: string } & (
    | { pageUrl: string; route?: string }
    | { pageUrl?: string; route: string }
  )
>;

type ErrorCollectEventBaseV2<
  TName extends string,
  TData,
> = CollectEventBaseV2<"error", TName, TData> &
  Readonly<{ attachments?: readonly ArtifactReferenceV2[] }>;

export type PageViewEventV2 = CollectEventBaseV2<
  "view",
  "page_view",
  PageViewDataV2
> &
  ViewIdentityV2;
export type PageEndEventV2 = CollectEventBaseV2<
  "view",
  "page_end",
  PageEndDataV2
> &
  ViewIdentityV2;
export type AppStartEventV2 = CollectEventBaseV2<
  "lifecycle",
  "app_start",
  AppLifecycleDataV2
>;
export type AppForegroundEventV2 = CollectEventBaseV2<
  "lifecycle",
  "app_foreground",
  AppLifecycleDataV2
>;
export type AppBackgroundEventV2 = CollectEventBaseV2<
  "lifecycle",
  "app_background",
  AppLifecycleDataV2
>;
export type ScreenViewEventV2 = CollectEventBaseV2<
  "view",
  "screen_view",
  ScreenViewDataV2
> &
  Readonly<{ viewId: string }>;
export type ScreenEndEventV2 = CollectEventBaseV2<
  "view",
  "screen_end",
  ScreenEndDataV2
> &
  Readonly<{ viewId: string }>;
export type ClickEventV2 = CollectEventBaseV2<"interaction", "click", ClickDataV2>;
export type ExposureEventV2 = CollectEventBaseV2<
  "interaction",
  "exposure",
  ExposureDataV2
>;
export type HttpEventV2 = CollectEventBaseV2<"network", "http", HttpDataV2>;
export type NavigationPerformanceEventV2 = CollectEventBaseV2<
  "performance",
  "navigation",
  NavigationPerformanceDataV2
>;
export type ResourcePerformanceEventV2 = CollectEventBaseV2<
  "performance",
  "resource",
  ResourcePerformanceDataV2
>;
export type WebVitalEventV2 = CollectEventBaseV2<
  "performance",
  "web_vital",
  WebVitalDataV2
>;
export type CustomMetricEventV2 = CollectEventBaseV2<
  "performance",
  "custom_metric",
  CustomMetricDataV2
>;
export type AppStartPerformanceEventV2 = CollectEventBaseV2<
  "performance",
  "app_start",
  AppStartPerformanceDataV2
>;
export type ScreenRenderPerformanceEventV2 = CollectEventBaseV2<
  "performance",
  "screen_render",
  ScreenRenderPerformanceDataV2
>;
export type HandledErrorEventV2 = ErrorCollectEventBaseV2<
  "handled",
  HandledErrorDataV2
>;
export type JavaScriptErrorEventV2 = ErrorCollectEventBaseV2<
  "javascript",
  JavaScriptErrorDataV2
>;
export type UnhandledRejectionEventV2 = ErrorCollectEventBaseV2<
  "unhandled_rejection",
  UnhandledRejectionDataV2
>;
export type ConsoleErrorEventV2 = ErrorCollectEventBaseV2<
  "console",
  ConsoleErrorDataV2
>;
export type ResourceErrorEventV2 = ErrorCollectEventBaseV2<
  "resource",
  ResourceErrorDataV2
>;
export type BlankScreenErrorEventV2 = ErrorCollectEventBaseV2<
  "blank_screen",
  BlankScreenErrorDataV2
>;
export type NativeCrashEventV2 = ErrorCollectEventBaseV2<
  "native_crash",
  NativeFailureDataV2
>;
export type AnrEventV2 = ErrorCollectEventBaseV2<"anr", NativeFailureDataV2>;
export type AppHangEventV2 = ErrorCollectEventBaseV2<
  "app_hang",
  NativeFailureDataV2
>;
export type CustomCollectEventV2 = CollectEventBaseV2<
  "custom",
  string,
  JsonObject
>;

export type BuiltInCollectEventV2 =
  | AppStartEventV2
  | AppForegroundEventV2
  | AppBackgroundEventV2
  | PageViewEventV2
  | PageEndEventV2
  | ScreenViewEventV2
  | ScreenEndEventV2
  | ClickEventV2
  | ExposureEventV2
  | HttpEventV2
  | NavigationPerformanceEventV2
  | ResourcePerformanceEventV2
  | WebVitalEventV2
  | CustomMetricEventV2
  | AppStartPerformanceEventV2
  | ScreenRenderPerformanceEventV2
  | HandledErrorEventV2
  | JavaScriptErrorEventV2
  | UnhandledRejectionEventV2
  | ConsoleErrorEventV2
  | ResourceErrorEventV2
  | BlankScreenErrorEventV2
  | NativeCrashEventV2
  | AnrEventV2
  | AppHangEventV2;

export type CollectEventV2 = BuiltInCollectEventV2 | CustomCollectEventV2;

export type CommonCollectEventV2 =
  | HttpEventV2
  | CustomMetricEventV2
  | HandledErrorEventV2
  | CustomCollectEventV2;

export type BrowserCollectEventV2 =
  | CommonCollectEventV2
  | PageViewEventV2
  | PageEndEventV2
  | ClickEventV2
  | ExposureEventV2
  | NavigationPerformanceEventV2
  | ResourcePerformanceEventV2
  | WebVitalEventV2
  | JavaScriptErrorEventV2
  | UnhandledRejectionEventV2
  | ConsoleErrorEventV2
  | ResourceErrorEventV2
  | BlankScreenErrorEventV2;

export type MiniAppCollectEventV2 =
  | CommonCollectEventV2
  | AppStartEventV2
  | AppForegroundEventV2
  | AppBackgroundEventV2
  | PageViewEventV2
  | PageEndEventV2
  | AppStartPerformanceEventV2
  | ScreenRenderPerformanceEventV2
  | JavaScriptErrorEventV2
  | UnhandledRejectionEventV2;

export type MiniGameCollectEventV2 =
  | CommonCollectEventV2
  | AppStartEventV2
  | AppForegroundEventV2
  | AppBackgroundEventV2
  | AppStartPerformanceEventV2
  | JavaScriptErrorEventV2
  | UnhandledRejectionEventV2;

export type AppleCollectEventV2 =
  | CommonCollectEventV2
  | AppStartEventV2
  | AppForegroundEventV2
  | AppBackgroundEventV2
  | ScreenViewEventV2
  | ScreenEndEventV2
  | AppStartPerformanceEventV2
  | ScreenRenderPerformanceEventV2
  | NativeCrashEventV2
  | AppHangEventV2;

export type AndroidCollectEventV2 =
  | CommonCollectEventV2
  | AppStartEventV2
  | AppForegroundEventV2
  | AppBackgroundEventV2
  | ScreenViewEventV2
  | ScreenEndEventV2
  | AppStartPerformanceEventV2
  | ScreenRenderPerformanceEventV2
  | NativeCrashEventV2
  | AnrEventV2;

export type CollectEventForCapabilityProfile<
  TProfile extends TraceraEventCapabilityProfile,
> = TProfile extends "browser"
  ? BrowserCollectEventV2
  : TProfile extends "uniapp" | "wechat_miniapp"
    ? MiniAppCollectEventV2
    : TProfile extends "wechat_minigame"
      ? MiniGameCollectEventV2
      : TProfile extends "apple"
        ? AppleCollectEventV2
        : AndroidCollectEventV2;
