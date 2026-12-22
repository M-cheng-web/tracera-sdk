import {
  deepFreeze,
  type CommandResult,
  type EventCandidate,
} from "@tracera/internal-core";
import { parseJsonObject, type JsonObject } from "@tracera/protocol";
import type { ExposureOptions } from "../types";

function nowMonotonic(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export class ExposureCollector {
  readonly #emit: (
    candidate: EventCandidate,
    allowDestroying?: boolean,
  ) => CommandResult;
  readonly #pageUrl: () => string | undefined;
  readonly #observers = new Map<number, IntersectionObserver>();
  readonly #targets = new Map<
    Element,
    { options: ExposureOptions; visible: boolean; visibleAt: number | null }
  >();

  constructor(options: Readonly<{
    emit: (
      candidate: EventCandidate,
      allowDestroying?: boolean,
    ) => CommandResult;
    pageUrl: () => string | undefined;
  }>) {
    this.#emit = options.emit;
    this.#pageUrl = options.pageUrl;
  }

  observe(element: Element, options: ExposureOptions): CommandResult {
    if (
      !(element instanceof Element) ||
      !options ||
      typeof options !== "object" ||
      this.#targets.has(element)
    ) {
      return { status: "rejected", reason: "invalid_input" };
    }
    if (this.#targets.size >= 1_000) {
      return { status: "dropped", reason: "queue_overflow" };
    }
    const threshold = options.threshold ?? 0.5;
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
      return { status: "rejected", reason: "invalid_input" };
    }
    if (
      typeof options.id !== "string" ||
      !options.id.trim() ||
      options.id !== options.id.trim() ||
      Array.from(options.id).length > 220 ||
      (options.name !== undefined &&
        (!options.name.trim() ||
          options.name !== options.name.trim() ||
          Array.from(options.name).length > 255))
    ) {
      return { status: "rejected", reason: "invalid_input" };
    }
    let normalizedData: JsonObject | undefined;
    try {
      normalizedData =
        options.attributes === undefined
          ? undefined
          : (deepFreeze(
              parseJsonObject(options.attributes),
            ) as JsonObject);
    } catch {
      return { status: "rejected", reason: "invalid_input" };
    }
    const normalizedOptions: ExposureOptions = Object.freeze({
      id: options.id,
      ...(options.name ? { name: options.name } : {}),
      threshold,
      ...(normalizedData ? { attributes: normalizedData } : {}),
    });
    let observer = this.#observers.get(threshold);
    if (!observer) {
      if (this.#observers.size >= 16) {
        return { status: "dropped", reason: "queue_overflow" };
      }
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const state = this.#targets.get(entry.target);
            if (!state) continue;
            state.visible =
              entry.isIntersecting && entry.intersectionRatio >= threshold;
            if (state.visible) {
              state.visibleAt ??= nowMonotonic();
            } else if (state.visibleAt !== null) {
              const durationMs = Math.max(
                0,
                nowMonotonic() - state.visibleAt,
              );
              state.visibleAt = null;
              this.#emit(this.#candidate(state.options, threshold, durationMs));
            }
          }
        },
        { threshold },
      );
      this.#observers.set(threshold, observer);
    }
    this.#targets.set(element, {
      options: normalizedOptions,
      visible: false,
      visibleAt: null,
    });
    observer.observe(element);
    return { status: "accepted" };
  }

  unobserve(element: Element, allowDestroying = false): CommandResult {
    const state = this.#targets.get(element);
    if (!state) return { status: "rejected", reason: "invalid_input" };
    const threshold = state.options.threshold ?? 0.5;
    this.#observers.get(threshold)?.unobserve(element);
    if (state.visibleAt !== null) {
      this.#emit(
        this.#candidate(
          state.options,
          threshold,
          Math.max(0, nowMonotonic() - state.visibleAt),
        ),
        allowDestroying,
      );
    }
    this.#targets.delete(element);
    return { status: "accepted" };
  }

  clear(allowDestroying = false): CommandResult {
    for (const element of [...this.#targets.keys()]) {
      this.unobserve(element, allowDestroying);
    }
    for (const observer of this.#observers.values()) observer.disconnect();
    this.#observers.clear();
    return { status: "accepted" };
  }

  settle(allowDestroying = false): void {
    for (const state of this.#targets.values()) {
      if (state.visibleAt === null) continue;
      this.#emit(
        this.#candidate(
          state.options,
          state.options.threshold ?? 0.5,
          Math.max(0, nowMonotonic() - state.visibleAt),
        ),
        allowDestroying,
      );
      state.visibleAt = null;
    }
  }

  resume(): void {
    const now = nowMonotonic();
    for (const state of this.#targets.values()) {
      if (state.visible && state.visibleAt === null) state.visibleAt = now;
    }
  }

  #candidate(
    options: ExposureOptions,
    threshold: number,
    durationMs: number,
  ): EventCandidate {
    const pageUrl = this.#pageUrl();
    return {
      type: "interaction",
      name: "exposure",
      ...(pageUrl ? { pageUrl } : {}),
      data: {
        trackingId: options.id,
        trackingName: options.name ?? options.id,
        threshold,
        durationMs,
      },
      ...(options.attributes ? { attributes: options.attributes } : {}),
    };
  }
}
