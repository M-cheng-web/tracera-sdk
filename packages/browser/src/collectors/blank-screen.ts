import type { EventCandidate } from "@tracera/internal-core";
import type { ResolvedTraceraOptions } from "../types";

const SPA_ROOT_IDS = new Set(["root", "app", "__nuxt", "__next"]);
const MIN_CONSECUTIVE_EMPTY_CHECKS = 2;

function isEmptyContainer(element: Element | null): boolean {
  if (
    !element ||
    element === document.body ||
    element === document.documentElement
  ) {
    return true;
  }
  const isSpaRoot =
    SPA_ROOT_IDS.has(element.id) || element.hasAttribute("data-reactroot");
  if (!isSpaRoot) return false;
  if (element.childElementCount === 0) {
    return (element.textContent ?? "").trim().length === 0;
  }
  // Treat a SPA root as empty if none of its direct children occupy visible area.
  for (let i = 0; i < element.children.length; i += 1) {
    const child = element.children[i]!;
    try {
      const rect = child.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function samplePoints(count: number): Array<readonly [number, number]> {
  const points: Array<readonly [number, number]> = [];
  const half = Math.max(2, Math.floor(count / 2));
  const w = innerWidth;
  const h = innerHeight;
  // Horizontal & vertical cross
  for (let i = 1; i <= half; i += 1) {
    const r = i / (half + 1);
    points.push([w * r, h * 0.5]);
    points.push([w * 0.5, h * r]);
  }
  // Both diagonals
  const diag = Math.max(2, Math.min(4, count - half));
  for (let i = 1; i <= diag; i += 1) {
    const r = i / (diag + 1);
    points.push([w * r, h * r]);
    points.push([w * (1 - r), h * r]);
  }
  return points;
}

export function installBlankScreenCollector(options: Readonly<{
  config: Exclude<
    ResolvedTraceraOptions["integrations"]["blankScreen"],
    false
  >;
  emit: (candidate: EventCandidate) => void;
  pageUrl: () => string | undefined;
}>): Readonly<{ restart: () => void; destroy: () => void }> {
  let started = 0;
  let reported = false;
  let consecutiveEmpty = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stop = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };

  const check = () => {
    if (reported) {
      stop();
      return;
    }
    if (
      document.visibilityState !== "visible" ||
      !Number.isFinite(innerWidth) ||
      !Number.isFinite(innerHeight) ||
      innerWidth <= 0 ||
      innerHeight <= 0
    ) {
      return;
    }
    const points = samplePoints(options.config.points);
    let empty = 0;
    for (const [x, y] of points) {
      const element = document.elementFromPoint(x, y);
      if (isEmptyContainer(element)) {
        empty += 1;
      }
    }
    const emptyRatio = points.length > 0 ? empty / points.length : 0;
    const isBlank = emptyRatio >= 1 - options.config.threshold;
    if (!isBlank) {
      // Content is visible — stop monitoring this view immediately.
      consecutiveEmpty = 0;
      stop();
      return;
    }
    consecutiveEmpty += 1;
    const elapsed = Date.now() - started;
    if (
      consecutiveEmpty >= MIN_CONSECUTIVE_EMPTY_CHECKS ||
      elapsed >= options.config.maxDurationMs
    ) {
      reported = true;
      const pageUrl = options.pageUrl();
      options.emit({
        type: "error",
        name: "blank_screen",
        ...(pageUrl ? { pageUrl } : {}),
        data: {
          severity: "error",
          emptyRatio: Number(emptyRatio.toFixed(4)),
          hits: empty,
          skeleton: false,
        },
      });
      stop();
    }
  };

  const restart = () => {
    stop();
    started = Date.now();
    reported = false;
    consecutiveEmpty = 0;
    timer = setInterval(check, options.config.intervalMs);
  };

  restart();
  return Object.freeze({ restart, destroy: stop });
}
