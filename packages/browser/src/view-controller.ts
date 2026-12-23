import {
  capturePageIdentity,
  randomId,
  type BreadcrumbBuffer,
  type CommandResult,
  type EventCandidate,
  type ResolvePageIdentity,
  type RuntimeContextSnapshot,
} from "@tracera/internal-core";
import {
  parseApplicationPageIdentity,
  sanitizeUrl,
  type JsonObject,
} from "@tracera/protocol";
import {
  currentPageUrl,
  type BrowserSessionController,
} from "./session-controller";
import type { PageEndBeaconStatus } from "./transport/page-end";

export type AtomicViewState = Readonly<{
  viewId: string;
  pageUrl: string;
  route?: string;
  pageIdentity?: RuntimeContextSnapshot["pageIdentity"];
}>;

export type ExplicitPageIdentityInput = Readonly<{
  key?: string;
  name?: string;
}>;

export type PendingNavigation = Readonly<{
  url: string;
  route?: string;
  referrer?: string;
  attributes?: JsonObject;
  pageIdentity?: ExplicitPageIdentityInput;
  transition: Readonly<{
    force?: boolean;
    navigationType?: string;
    exposureSettled?: boolean;
  }>;
}>;

type ViewContextRecord = {
  startedAt: number;
  endedAt?: number;
  context: RuntimeContextSnapshot;
};

export type CommitViewCallbacks = Readonly<{
  notifyCapture: (
    event: Readonly<{ type: EventCandidate["type"]; name: string }>,
    result: CommandResult,
  ) => CommandResult;
  settleExposure: () => void;
  resumeExposure: () => void;
  restartBlankScreen: () => void;
  resolvePageIdentity?: ResolvePageIdentity;
  warn: (code: string, message?: string) => void;
  captureContext: () => RuntimeContextSnapshot;
  enqueue: (
    event: EventCandidate,
    allowDestroying?: boolean,
    touch?: boolean,
    context?: RuntimeContextSnapshot,
  ) => CommandResult;
  breadcrumbs: BreadcrumbBuffer;
  isOptedOut: () => boolean;
  onCommitted: () => void;
}>;

export type ViewSessionRotationDeps = Readonly<{
  session: BrowserSessionController;
  commitCallbacks: CommitViewCallbacks;
  pageViewIntegrationEnabled: boolean;
  isActive: () => boolean;
  flush: () => Promise<void>;
  bumpContextRevision: () => void;
  onSessionRotated: () => void;
}>;

function baseViewEvent(
  name: string,
  data: JsonObject,
  url: string | undefined,
): EventCandidate {
  return {
    type: "view",
    name,
    ...(url ? { pageUrl: url } : {}),
    data,
  };
}

export class BrowserViewController {
  #viewId = randomId("view");
  #currentView: AtomicViewState | null = null;
  #viewVisibleStartedAt: number | null = null;
  #viewVisibleDurationMs = 0;
  #activeViewContext: RuntimeContextSnapshot | null = null;
  #documentViewContext: RuntimeContextSnapshot | null = null;
  readonly #viewContextHistory: ViewContextRecord[] = [];
  #lastReportedUrl = "";
  #lastReportedKey = "";
  #lastReportedAt = 0;
  #viewTransitioning = false;
  #viewRecorded = false;
  #viewFinished = false;
  #pageEndSent = false;
  #pageEndBeacon: PageEndBeaconStatus;

  constructor() {
    this.#pageEndBeacon =
      typeof navigator.sendBeacon === "function"
        ? "not_attempted"
        : "unsupported";
  }

  get viewId(): string {
    return this.#currentView?.viewId ?? this.#viewId;
  }

  get currentView(): AtomicViewState | null {
    return this.#currentView;
  }

  get lastReportedUrl(): string {
    return this.#lastReportedUrl;
  }

  get isTransitioning(): boolean {
    return this.#viewTransitioning;
  }

  get isPageEndSent(): boolean {
    return this.#pageEndSent;
  }

  get pageEndBeacon(): PageEndBeaconStatus {
    return this.#pageEndBeacon;
  }

  setPageEndBeacon(status: PageEndBeaconStatus): void {
    this.#pageEndBeacon = status;
  }

  markPageEndSent(): void {
    this.#pageEndSent = true;
  }

  resetDedupeWindow(): void {
    this.#lastReportedKey = "";
    this.#lastReportedAt = 0;
  }

  documentContext(fallback: () => RuntimeContextSnapshot): RuntimeContextSnapshot {
    return this.#documentViewContext ?? fallback();
  }

  contextAt(occurredAt: number): RuntimeContextSnapshot | null {
    for (let index = this.#viewContextHistory.length - 1; index >= 0; index -= 1) {
      const record = this.#viewContextHistory[index]!;
      if (
        record.startedAt <= occurredAt &&
        (record.endedAt === undefined || occurredAt <= record.endedAt)
      ) {
        return record.context;
      }
    }
    const first = this.#viewContextHistory[0];
    return first && occurredAt < first.startedAt
      ? this.#documentViewContext
      : null;
  }

  pauseVisibility(at = Date.now()): void {
    if (this.#viewVisibleStartedAt === null) return;
    this.#viewVisibleDurationMs += Math.max(0, at - this.#viewVisibleStartedAt);
    this.#viewVisibleStartedAt = null;
  }

  resumeVisibility(at = Date.now()): void {
    if (this.#viewFinished || this.#viewVisibleStartedAt !== null) return;
    this.#viewVisibleStartedAt = at;
  }

  buildPageEnd(
    reason: "navigation" | "pagehide" | "bfcache" | "session_reset" | "destroy",
    occurredAt = Date.now(),
  ): Readonly<{
    candidate: EventCandidate;
    context: RuntimeContextSnapshot;
  }> | null {
    if (
      !this.#lastReportedUrl ||
      this.#viewFinished ||
      !this.#activeViewContext
    ) {
      return null;
    }
    this.pauseVisibility(occurredAt);
    this.#viewFinished = true;
    const record = this.#viewContextHistory.at(-1);
    if (record && record.context.viewId === this.#activeViewContext.viewId) {
      record.endedAt = occurredAt;
    }
    return Object.freeze({
      candidate: baseViewEvent(
        "page_end",
        {
          durationMs: Math.max(0, this.#viewVisibleDurationMs),
          reason,
        },
        this.#lastReportedUrl,
      ),
      context: this.#activeViewContext,
    });
  }

  finishView(
    reason: "navigation" | "session_reset" | "destroy",
    enqueue: CommitViewCallbacks["enqueue"],
    allowDestroying = false,
    occurredAt = Date.now(),
  ): void {
    const closing = this.buildPageEnd(reason, occurredAt);
    if (!closing) return;
    enqueue(
      { ...closing.candidate, occurredAt },
      allowDestroying,
      false,
      closing.context,
    );
  }

  commitView(
    nextUrl: string,
    nextRoute: string | undefined,
    referrer: string | undefined,
    attributes: JsonObject | undefined,
    transition: Readonly<{
      force?: boolean;
      navigationType?: string;
      exposureSettled?: boolean;
    }>,
    now: number,
    skipClosingPrevious: boolean,
    callbacks: CommitViewCallbacks,
    explicitPageIdentity?: ExplicitPageIdentityInput,
  ): CommandResult {
    const dedupeKey = `${nextUrl}|${nextRoute ?? ""}|${explicitPageIdentity?.key ?? ""}|${explicitPageIdentity?.name ?? ""}`;
    if (
      transition.force !== true &&
      dedupeKey === this.#lastReportedKey &&
      now - this.#lastReportedAt < 100
    ) {
      return callbacks.notifyCapture(
        { type: "view", name: "page_view" },
        { status: "dropped", reason: "invalid_input" },
      );
    }
    this.#viewTransitioning = true;
    try {
      if (!skipClosingPrevious && this.#lastReportedUrl) {
        if (transition.exposureSettled !== true) {
          callbacks.settleExposure();
        }
        this.finishView("navigation", callbacks.enqueue, false, now);
      }
      const previousUrl =
        this.#lastReportedUrl ||
        sanitizeUrl(referrer ?? document.referrer, location.href);
      // Resolve pageIdentity before mutating any live view field so (url, route, pageIdentity)
      // always commit together as a single atomic, immutable snapshot.
      const nextPageIdentity = (() => {
        if (explicitPageIdentity?.key || explicitPageIdentity?.name) {
          try {
            return Object.freeze(
              parseApplicationPageIdentity({
                key: explicitPageIdentity.key ?? nextRoute ?? nextUrl,
                ...(explicitPageIdentity.name
                  ? { name: explicitPageIdentity.name }
                  : {}),
              }),
            );
          } catch {
            callbacks.warn("PAGE_IDENTITY_INVALID");
            return undefined;
          }
        }
        return capturePageIdentity(
          callbacks.resolvePageIdentity,
          { pageUrl: nextUrl, ...(nextRoute ? { route: nextRoute } : {}) },
          () => callbacks.warn("PAGE_IDENTITY_INVALID"),
        );
      })();
      const nextViewId = randomId("view");
      const nextView: AtomicViewState = Object.freeze({
        viewId: nextViewId,
        pageUrl: nextUrl,
        ...(nextRoute ? { route: nextRoute } : {}),
        ...(nextPageIdentity ? { pageIdentity: nextPageIdentity } : {}),
      });
      this.#viewId = nextViewId;
      this.#currentView = nextView;
      this.#viewVisibleDurationMs = 0;
      this.#viewVisibleStartedAt =
        document.visibilityState === "hidden" ? null : now;
      this.#viewFinished = false;
      this.#pageEndSent = false;
      this.#pageEndBeacon =
        typeof navigator.sendBeacon === "function"
          ? "not_attempted"
          : "unsupported";
      this.#lastReportedUrl = nextUrl;
      this.#lastReportedKey = dedupeKey;
      this.#lastReportedAt = now;
      const context = callbacks.captureContext();
      this.#activeViewContext = context;
      this.#viewContextHistory.push({ startedAt: now, context });
      if (this.#viewContextHistory.length > 64) this.#viewContextHistory.shift();
      const navigationType =
        transition.navigationType ??
        (performance.getEntriesByType("navigation")[0]
          ? (
              performance.getEntriesByType(
                "navigation",
              )[0] as PerformanceNavigationTiming
            ).type
          : "navigate");
      if (
        this.#documentViewContext === null ||
        navigationType === "back_forward"
      ) {
        this.#documentViewContext = context;
      }
      const result = callbacks.enqueue(
        {
          ...baseViewEvent(
            "page_view",
            {
              ...(previousUrl ? { referrer: previousUrl } : {}),
              navigationType,
            },
            nextUrl,
          ),
          occurredAt: now,
          ...(nextRoute ? { route: nextRoute } : {}),
          ...(attributes ? { attributes } : {}),
        },
        false,
        false,
        context,
      );
      this.#viewRecorded = result.status === "accepted";
      if (!callbacks.isOptedOut()) {
        callbacks.breadcrumbs.push({
          timestamp: now,
          category: "navigation",
          message: nextRoute || nextUrl,
          level: "info",
          data: {
            navigationType,
            ...(previousUrl ? { from: previousUrl } : {}),
          },
        });
      }
      callbacks.resumeExposure();
      callbacks.restartBlankScreen();
      callbacks.onCommitted();
      return result;
    } finally {
      this.#viewTransitioning = false;
    }
  }

  /** Consent given on an already open page still counts that page once. */
  reportUnrecordedView(deps: ViewSessionRotationDeps): void {
    const view = this.#currentView;
    if (!view || this.#viewRecorded || this.#viewTransitioning) return;
    this.#lastReportedUrl = "";
    this.commitView(
      view.pageUrl,
      view.route,
      undefined,
      undefined,
      { force: true },
      Date.now(),
      true,
      deps.commitCallbacks,
      view.pageIdentity,
    );
  }

  changeView(
    deps: ViewSessionRotationDeps,
    url?: string,
    route?: string,
    referrer?: string,
    attributes?: JsonObject,
    transition: PendingNavigation["transition"] = {},
    explicitPageIdentity?: ExplicitPageIdentityInput,
  ): CommandResult {
    if (this.#viewTransitioning) {
      return deps.commitCallbacks.notifyCapture(
        { type: "view", name: "page_view" },
        { status: "dropped", reason: "invalid_input" },
      );
    }
    const nextUrl = sanitizeUrl(url ?? location.href, location.href);
    if (!nextUrl) {
      return deps.commitCallbacks.notifyCapture(
        { type: "view", name: "page_view" },
        { status: "rejected", reason: "invalid_input" },
      );
    }
    const nextRoute = route?.slice(0, 2_000);
    const now = Date.now();
    // Merge idle session rotation and SPA navigation into a single atomic
    // (url, route, pageIdentity) view commit so no torn route/session pair can exist.
    if (
      deps.isActive() &&
      !deps.session.isRotating &&
      deps.session.isExpired(now)
    ) {
      return (
        this.rotateSession(deps, now, {
          url: nextUrl,
          ...(nextRoute !== undefined ? { route: nextRoute } : {}),
          ...(referrer !== undefined ? { referrer } : {}),
          ...(attributes !== undefined ? { attributes } : {}),
          ...(explicitPageIdentity ? { pageIdentity: explicitPageIdentity } : {}),
          transition,
        }) ?? { status: "accepted" }
      );
    }
    if (deps.isActive() && !deps.session.isRotating) {
      deps.session.recordActivity(now);
    }
    return this.commitView(
      nextUrl,
      nextRoute,
      referrer,
      attributes,
      transition,
      now,
      false,
      deps.commitCallbacks,
      explicitPageIdentity,
    );
  }

  rotateSession(
    deps: ViewSessionRotationDeps,
    now = Date.now(),
    pendingNavigation?: PendingNavigation,
    onBeforeNewSession?: () => void,
  ): CommandResult | undefined {
    let previousUrl = "";
    let previousRoute: string | undefined;
    let previousPageIdentity: AtomicViewState["pageIdentity"];
    return deps.session.rotate<CommandResult | undefined>(now, {
      beforeRotate: ({ logicalEndAt }) => {
        previousUrl = this.#lastReportedUrl;
        previousRoute = this.#currentView?.route;
        previousPageIdentity = this.#currentView?.pageIdentity;
        if (previousUrl) {
          deps.commitCallbacks.settleExposure();
          this.finishView(
            "session_reset",
            deps.commitCallbacks.enqueue,
            false,
            logicalEndAt,
          );
        }
        void deps.flush();
        onBeforeNewSession?.();
        deps.bumpContextRevision();
      },
      afterRotate: (_state, at) => {
        this.resetDedupeWindow();
        let viewResult: CommandResult | undefined;
        if (pendingNavigation) {
          viewResult = this.commitView(
            pendingNavigation.url,
            pendingNavigation.route,
            pendingNavigation.referrer ?? previousUrl,
            pendingNavigation.attributes,
            {
              ...pendingNavigation.transition,
              force: true,
              exposureSettled: true,
            },
            at,
            true,
            deps.commitCallbacks,
            pendingNavigation.pageIdentity,
          );
        } else if (previousUrl || deps.pageViewIntegrationEnabled) {
          const nextUrl = currentPageUrl();
          const locationRoute = `${location.pathname}${location.hash}`;
          const sameUrl = Boolean(nextUrl && nextUrl === previousUrl);
          const nextRoute =
            sameUrl && previousRoute !== undefined
              ? previousRoute
              : locationRoute;
          if (nextUrl) {
            viewResult = this.commitView(
              nextUrl,
              nextRoute,
              previousUrl,
              undefined,
              { force: true, exposureSettled: true },
              at,
              true,
              deps.commitCallbacks,
              sameUrl ? previousPageIdentity : undefined,
            );
          }
        }
        deps.onSessionRotated();
        return viewResult;
      },
    });
  }
}
