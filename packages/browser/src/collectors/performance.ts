import type {
  EventCandidate,
  RuntimeContextSnapshot,
} from "@tracera/internal-core";
import { sanitizeUrl, type JsonObject } from "@tracera/protocol";
import { onCLS, onFCP, onINP, onLCP, onTTFB } from "web-vitals";
import type { Metric } from "web-vitals";
import type { ResolvedTraceraOptions } from "../types";

const MAX_DURATION_MS = 86_400_000;
const NAVIGATION_TIMING_RETRY_DELAY_MS = 25;
const NAVIGATION_TIMING_MAX_ATTEMPTS = 20;
type WebVitalMetric = Readonly<Metric>;
const webVitalSubscribers = new Set<(metric: WebVitalMetric) => void>();
let webVitalsInstalled = false;

function subscribeWebVitals(
  subscriber: (metric: WebVitalMetric) => void,
): () => void {
  webVitalSubscribers.add(subscriber);
  if (!webVitalsInstalled) {
    webVitalsInstalled = true;
    const report = (metric: WebVitalMetric) => {
      for (const listener of webVitalSubscribers) listener(metric);
    };
    // web-vitals deliberately owns page-lifetime observers and does not expose
    // disconnect handles. Install it once per realm, then make SDK clients
    // subscribe/unsubscribe so reinitialization cannot multiply observers.
    onCLS(report);
    onFCP(report);
    onINP(report);
    onLCP(report);
    onTTFB(report);
  }
  return () => webVitalSubscribers.delete(subscriber);
}

export class PerformanceCollector {
  readonly #config: Exclude<
    ResolvedTraceraOptions["integrations"]["performance"],
    false
  >;
  readonly #emit: (
    candidate: EventCandidate,
    context: RuntimeContextSnapshot,
    allowDestroying?: boolean,
  ) => void;
  readonly #isInternalUrl: (url: string) => boolean;
  readonly #documentContext: () => RuntimeContextSnapshot;
  readonly #contextAt: (occurredAt: number) => RuntimeContextSnapshot | null;
  readonly #observers: PerformanceObserver[] = [];
  #cancelNavigationCollection: (() => void) | null = null;
  #unsubscribeWebVitals: (() => void) | null = null;
  #active = false;

  constructor(options: Readonly<{
    config: Exclude<
      ResolvedTraceraOptions["integrations"]["performance"],
      false
    >;
    emit: (
      candidate: EventCandidate,
      context: RuntimeContextSnapshot,
      allowDestroying?: boolean,
    ) => void;
    isInternalUrl: (url: string) => boolean;
    documentContext: () => RuntimeContextSnapshot;
    contextAt: (occurredAt: number) => RuntimeContextSnapshot | null;
  }>) {
    this.#config = options.config;
    this.#emit = options.emit;
    this.#isInternalUrl = options.isInternalUrl;
    this.#documentContext = options.documentContext;
    this.#contextAt = options.contextAt;
  }

  start(): () => void {
    this.#active = true;
    if (this.#config.navigation) {
      const context = this.#documentContext();
      let timer: number | undefined;
      let attempts = 0;
      function scheduleNavigationCollection(delay = 0) {
        timer = window.setTimeout(collectNavigation, delay);
      }
      const onLoad = () => scheduleNavigationCollection();
      const collectNavigation = () => {
        timer = undefined;
        if (!this.#active) return;
        attempts += 1;
        const entry = performance.getEntriesByType("navigation")[0] as
          | PerformanceNavigationTiming
          | undefined;
        if (!entry) {
          if (attempts < NAVIGATION_TIMING_MAX_ATTEMPTS) {
            scheduleNavigationCollection(NAVIGATION_TIMING_RETRY_DELAY_MS);
          }
          return;
        }
        const values = {
          durationMs: entry.duration,
          domParseMs: Math.max(0, entry.domInteractive - entry.responseEnd),
        };
        if (values.durationMs === 0 || entry.loadEventEnd === 0) {
          if (attempts < NAVIGATION_TIMING_MAX_ATTEMPTS) {
            scheduleNavigationCollection(NAVIGATION_TIMING_RETRY_DELAY_MS);
          }
          return;
        }
        if (
          values.durationMs <= 0 ||
          Object.values(values).some(
            (value) =>
              !Number.isFinite(value) || value < 0 || value > MAX_DURATION_MS,
          )
        ) {
          return;
        }
        this.#emitPerformance(
          "navigation",
          values,
          Math.round(performance.timeOrigin + entry.loadEventEnd),
          context,
        );
      };
      if (document.readyState === "complete") {
        scheduleNavigationCollection();
      } else {
        window.addEventListener("load", onLoad, {
          once: true,
        });
      }
      this.#cancelNavigationCollection = () => {
        window.removeEventListener("load", onLoad);
        if (timer !== undefined) window.clearTimeout(timer);
        timer = undefined;
      };
    }
    if (this.#config.resource) {
      this.#observe("resource", (entry) => {
        const resourceUrl = sanitizeUrl(entry.name, location.href);
        if (!resourceUrl || this.#isInternalUrl(resourceUrl)) return;
        const durationMs = entry.duration;
        const occurredAt = Math.round(
          performance.timeOrigin + entry.startTime + entry.duration,
        );
        const context = this.#contextAt(
          Math.round(performance.timeOrigin + entry.startTime),
        );
        if (!context) return;
        const transferSize =
          (entry as PerformanceResourceTiming).transferSize || 0;
        if (
          !Number.isFinite(durationMs) ||
          durationMs < 0 ||
          durationMs > MAX_DURATION_MS ||
          !Number.isFinite(transferSize) ||
          transferSize < 0 ||
          transferSize > Number.MAX_SAFE_INTEGER
        ) {
          return;
        }
        this.#emitPerformance("resource", {
          url: resourceUrl,
          durationMs,
          initiatorType:
            (entry as PerformanceResourceTiming).initiatorType?.slice(0, 80) ||
            "other",
          transferSize,
        }, occurredAt, context);
      });
    }
    if (this.#config.webVitals) {
      const context = this.#documentContext();
      const report = (metric: WebVitalMetric) => {
        if (
          !this.#active ||
          !Number.isFinite(metric.value) ||
          metric.value < 0 ||
          metric.value > MAX_DURATION_MS
        ) {
          return;
        }
        const lastEntry = metric.entries.at(-1);
        const occurredAt = Math.round(
          performance.timeOrigin +
            (lastEntry
              ? lastEntry.startTime + lastEntry.duration
              : performance.now()),
        );
        this.#emitPerformance("web_vital", {
          metricId: metric.id,
          metricName: metric.name,
          value: metric.value,
          unit: metric.name === "CLS" ? "score" : "ms",
        }, occurredAt, context);
      };
      this.#unsubscribeWebVitals = subscribeWebVitals(report);
    }
    return () => {
      this.#active = false;
      this.#cancelNavigationCollection?.();
      this.#cancelNavigationCollection = null;
      this.#unsubscribeWebVitals?.();
      this.#unsubscribeWebVitals = null;
      for (const observer of this.#observers) observer.disconnect();
      this.#observers.splice(0);
    };
  }

  #emitPerformance(
    name: "navigation" | "resource" | "web_vital",
    data: JsonObject,
    occurredAt: number,
    context: RuntimeContextSnapshot,
    allowDestroying = false,
  ): void {
    this.#emit(
      {
        type: "performance",
        name,
        occurredAt,
        data,
      },
      context,
      allowDestroying,
    );
  }

  #observe(type: string, callback: (entry: PerformanceEntry) => void): void {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) callback(entry);
      });
      observer.observe({ type, buffered: true });
      this.#observers.push(observer);
    } catch {
      // Unsupported entry types simply produce no fact.
    }
  }
}
