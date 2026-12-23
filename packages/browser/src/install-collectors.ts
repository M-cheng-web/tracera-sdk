import {
  TelemetryPipeline,
  type BreadcrumbBuffer,
  type CommandResult,
  type EventCandidate,
  type RuntimeContextSnapshot,
} from "@tracera/internal-core";
import {
  TRACERA_EVENT_CAPABILITY_PROFILE,
  sanitizeUrl,
  type CollectionPolicyV2,
  type CollectRequestV2,
  type JsonObject,
  type SdkRoutes,
} from "@tracera/protocol";
import { installBlankScreenCollector } from "./collectors/blank-screen";
import { ClickCollector } from "./collectors/click";
import { installErrorCollector } from "./collectors/errors";
import { ExposureCollector } from "./collectors/exposure";
import { installHttpCollector } from "./collectors/http";
import { installPageViewCollector } from "./collectors/page-view";
import { PerformanceCollector } from "./collectors/performance";
import { currentPageUrl } from "./session-controller";
import {
  BROWSER_KEEPALIVE_BUDGET_BYTES,
  createBrowserCollectTransport,
} from "./transport/collect";
import {
  installPageEndBeacon,
  type PageEndBeaconStatus,
} from "./transport/page-end";
import type { ResolvedTraceraOptions } from "./types";

type Cleanup = () => void;

export function isInternalSdkUrl(routes: SdkRoutes, input: string): boolean {
  const sanitized = sanitizeUrl(input, location.href);
  if (!sanitized) return false;
  const pathname = new URL(sanitized).pathname;
  const server = new URL(routes.serverUrl);
  if (new URL(sanitized).origin !== server.origin) return false;
  return [
    new URL(routes.collectUrl).pathname,
    new URL(routes.collectVerifyUrl).pathname,
    new URL(routes.beaconUrl).pathname,
    new URL(routes.artifactTicketUrl).pathname.replace(/\/upload-tickets$/, ""),
    new URL(routes.pageSpyApiUrl).pathname,
  ].some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

export type InstallCollectorsDeps = Readonly<{
  options: ResolvedTraceraOptions;
  routes: SdkRoutes;
  pipeline: TelemetryPipeline;
  breadcrumbs: BreadcrumbBuffer;
  isActive: () => boolean;
  isOptedOut: () => boolean;
  changeView: (
    url?: string,
    route?: string,
    referrer?: string,
    attributes?: undefined,
    transition?: Readonly<{ force?: boolean; navigationType?: string }>,
  ) => void;
  captureContext: (touch?: boolean) => RuntimeContextSnapshot;
  documentContext: () => RuntimeContextSnapshot;
  contextAt: (occurredAt: number) => RuntimeContextSnapshot | null;
  enqueue: (
    event: EventCandidate,
    allowDestroying?: boolean,
    touch?: boolean,
    context?: RuntimeContextSnapshot,
  ) => CommandResult;
  enqueueError: (candidate: EventCandidate) => void;
  touch: () => void;
  pauseViewVisibility: (at: number) => void;
  resumeViewVisibility: (at: number) => void;
  onPageHideReleaseErrors: () => void;
  onPageRestored: () => void;
  isDispatchingLocalEvent: () => boolean;
  isErrorCollectionEnabled: () => boolean;
  preparePageEnd: (
    event: PageTransitionEvent,
  ) => Readonly<{
    candidate: EventCandidate;
    context: RuntimeContextSnapshot;
  }> | null;
  shouldSkipPageEndBeacon: () => boolean;
  markPageEndSent: () => void;
  setPageEndBeaconStatus: (status: PageEndBeaconStatus) => void;
  warn: (code: string, message?: string) => void;
}>;

export type InstalledBrowserCollectors = Readonly<{
  clickCollector: ClickCollector | null;
  exposureCollector: ExposureCollector | null;
  performanceCollector: PerformanceCollector | null;
  cleanups: Cleanup[];
  restartBlankScreen: () => void;
}>;

export function createBrowserPipeline(
  input: Readonly<{
    options: ResolvedTraceraOptions;
    routes: SdkRoutes;
    fetch: typeof fetch;
    context: () => RuntimeContextSnapshot;
    onReport: (request: Readonly<CollectRequestV2>) => void;
    onPluginControl: (name: string, control: JsonObject) => void;
    onInvalidPluginControl: (name: string) => void;
    pluginControlNames: () => string[];
    onCollectionPolicy: (policy: CollectionPolicyV2) => void;
    warn: (code: string, message?: string) => void;
  }>,
): TelemetryPipeline {
  return new TelemetryPipeline({
    capabilityProfile: TRACERA_EVENT_CAPABILITY_PROFILE.BROWSER,
    context: input.context,
    maxEvents: input.options.batch.maxEvents,
    transport: createBrowserCollectTransport({
      fetch: input.fetch,
      routes: input.routes,
      accessKey: input.options.accessKey,
      resolveRequestHeaders: input.options.hooks.resolveRequestHeaders,
      diagnostic: input.warn,
    }),
    ...(input.options.hooks.beforeEvent
      ? { beforeEvent: input.options.hooks.beforeEvent }
      : {}),
    ...(input.options.requestExtensions === undefined
      ? {}
      : { requestExtensions: input.options.requestExtensions }),
    onReport: input.onReport,
    onPluginControl: input.onPluginControl,
    onInvalidPluginControl: input.onInvalidPluginControl,
    pluginControlNames: input.pluginControlNames,
    onCollectionPolicy: input.onCollectionPolicy,
    onInvalidCollectionPolicy: () => input.warn("COLLECTION_POLICY_INVALID"),
    shouldReadControl: () => true,
  });
}

export function installBrowserCollectors(
  deps: InstallCollectorsDeps,
): InstalledBrowserCollectors {
  const { options, routes, pipeline, breadcrumbs } = deps;
  const exposureCollector = options.integrations.exposure
    ? new ExposureCollector({
        emit: (candidate, allowDestroying) =>
          deps.enqueue(candidate, allowDestroying),
        pageUrl: currentPageUrl,
      })
    : null;
  const clickCollector = options.integrations.click
    ? new ClickCollector({
        config: options.integrations.click,
        emit: (candidate) => {
          deps.enqueue(candidate);
        },
        pageUrl: currentPageUrl,
      })
    : null;
  const performanceCollector = options.integrations.performance
    ? new PerformanceCollector({
        config: options.integrations.performance,
        emit: (candidate, context, allowDestroying) => {
          deps.enqueue(candidate, allowDestroying, false, context);
        },
        isInternalUrl: (url) => isInternalSdkUrl(routes, url),
        documentContext: deps.documentContext,
        contextAt: deps.contextAt,
      })
    : null;

  const cleanups: Cleanup[] = [];
  let restartBlankScreen: (() => void) | null = null;

  try {
    if (options.integrations.pageView) {
      cleanups.push(
        installPageViewCollector((url, route, referrer, transition) => {
          deps.changeView(url, route, referrer, undefined, transition);
        }),
      );
    }
    if (options.integrations.http) {
      cleanups.push(
        installHttpCollector({
          ...(options.hooks.checkRequest
            ? { checkRequest: options.hooks.checkRequest }
            : {}),
          isInternalUrl: (url) => isInternalSdkUrl(routes, url),
          captureContext: () => deps.captureContext(true),
          emit: (candidate, context) => {
            deps.enqueue(candidate, false, false, context);
          },
          onBreadcrumb: (fact) => {
            if (deps.isOptedOut()) return;
            breadcrumbs.push({
              timestamp: fact.occurredAt,
              category: "http",
              level: fact.outcome === "failure" ? "error" : "info",
              message: `${fact.method} ${fact.url} -> ${fact.status ?? "err"} (${fact.durationMs}ms)`,
              data: {
                method: fact.method,
                status: fact.status,
                durationMs: fact.durationMs,
                outcome: fact.outcome,
              },
            });
          },
          warn: deps.warn,
        }),
      );
    }
    if (options.integrations.errors) {
      cleanups.push(
        installErrorCollector({
          emit: (candidate) => {
            deps.enqueueError(candidate);
          },
          onConsoleWarn: (message) => {
            breadcrumbs.push({
              category: "console",
              level: "warning",
              message,
            });
          },
          shouldCaptureConsole: () =>
            deps.isActive() &&
            !deps.isOptedOut() &&
            !deps.isDispatchingLocalEvent() &&
            deps.isErrorCollectionEnabled(),
          pageUrl: currentPageUrl,
        }),
      );
    }
    // Lightweight passive structural click breadcrumb (zero input values or raw text)
    const onBreadcrumbClick = (event: MouseEvent) => {
      if (!deps.isActive() || deps.isOptedOut()) return;
      try {
        const target = event.target;
        if (!(target instanceof Element)) return;
        const tag = target.tagName.toLowerCase();
        const elementId = target.getAttribute("id");
        const id = elementId ? `#${elementId.slice(0, 60)}` : "";
        const role = target.getAttribute("role")?.slice(0, 40) ?? "";
        const trackId =
          target.getAttribute("data-tracera-track-id")?.slice(0, 80) ?? "";
        const summary = `${tag}${id}${role ? `[role=${role}]` : ""}${trackId ? `[track=${trackId}]` : ""}`;
        breadcrumbs.push({
          category: "click",
          level: "info",
          message: summary,
        });
      } catch {
        // Isolated from host click handling.
      }
    };
    document.addEventListener("click", onBreadcrumbClick, {
      capture: true,
      passive: true,
    });
    cleanups.push(() =>
      document.removeEventListener("click", onBreadcrumbClick, {
        capture: true,
      }),
    );
    if (performanceCollector) {
      cleanups.push(performanceCollector.start());
    }
    if (clickCollector) {
      cleanups.push(clickCollector.start());
    }
    if (options.integrations.blankScreen) {
      const blankScreen = installBlankScreenCollector({
        config: options.integrations.blankScreen,
        emit: (candidate) => {
          deps.enqueueError(candidate);
        },
        pageUrl: currentPageUrl,
      });
      restartBlankScreen = blankScreen.restart;
      cleanups.push(() => {
        restartBlankScreen = null;
        blankScreen.destroy();
      });
    }
    const onHiddenKeepaliveFlush = () => {
      if (!deps.isActive() || deps.isOptedOut()) return;
      if (pipeline.size === 0) return;
      void pipeline.flush({
        budgetMs: 2_000,
        keepalive: true,
        maxBatchBytes: BROWSER_KEEPALIVE_BUDGET_BYTES,
        maxTotalBytes: BROWSER_KEEPALIVE_BUDGET_BYTES,
      });
    };
    const onPageHideReleaseErrors = () => {
      deps.onPageHideReleaseErrors();
    };
    window.addEventListener("pagehide", onPageHideReleaseErrors);
    cleanups.push(() =>
      window.removeEventListener("pagehide", onPageHideReleaseErrors),
    );
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) deps.onPageRestored();
    };
    window.addEventListener("pageshow", onPageShow);
    cleanups.push(() => window.removeEventListener("pageshow", onPageShow));
    if (exposureCollector) {
      const settleExposure = () => {
        try {
          exposureCollector.settle();
        } catch {
          /* host lifecycle stays isolated */
        }
      };
      window.addEventListener("pagehide", settleExposure);
      const onVisibilityChange = () => {
        const now = Date.now();
        if (document.visibilityState === "hidden") {
          exposureCollector.settle();
          deps.pauseViewVisibility(now);
          onHiddenKeepaliveFlush();
        } else {
          deps.touch();
          deps.resumeViewVisibility(now);
          exposureCollector.resume();
        }
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      cleanups.push(() =>
        window.removeEventListener("pagehide", settleExposure),
      );
      cleanups.push(() =>
        document.removeEventListener("visibilitychange", onVisibilityChange),
      );
    } else {
      const onVisibilityChange = () => {
        const now = Date.now();
        if (document.visibilityState === "hidden") {
          deps.pauseViewVisibility(now);
          onHiddenKeepaliveFlush();
        } else {
          deps.touch();
          deps.resumeViewVisibility(now);
        }
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      cleanups.push(() =>
        document.removeEventListener("visibilitychange", onVisibilityChange),
      );
    }
    cleanups.push(
      installPageEndBeacon({
        pipeline,
        routes,
        accessKey: options.accessKey,
        beforeBeacon: options.hooks.beforeBeacon,
        prepare: (event) => {
          const occurredAt = Date.now();
          const closing = deps.preparePageEnd(event);
          return closing
            ? pipeline.prepare(
                { ...closing.candidate, occurredAt },
                closing.context,
              )
            : null;
        },
        alreadySent: deps.shouldSkipPageEndBeacon,
        markSent: deps.markPageEndSent,
        setStatus: deps.setPageEndBeaconStatus,
        warn: deps.warn,
      }),
    );
    let flushTimer: ReturnType<typeof setInterval> | undefined = setInterval(
      () => {
        // Repeating plugin presence is piggybacked on real telemetry. The
        // interval must not turn Collect into a hidden control polling loop.
        if (pipeline.size > 0 && !deps.isOptedOut()) void pipeline.flush();
      },
      options.batch.flushIntervalMs,
    );
    cleanups.push(() => {
      if (flushTimer !== undefined) clearInterval(flushTimer);
      flushTimer = undefined;
    });
    return {
      clickCollector,
      exposureCollector,
      performanceCollector,
      cleanups,
      restartBlankScreen: () => {
        restartBlankScreen?.();
      },
    };
  } catch (error) {
    for (const cleanup of [...cleanups].reverse()) {
      try {
        cleanup();
      } catch {
        // Constructor rollback must continue across independent collectors.
      }
    }
    throw error;
  }
}
