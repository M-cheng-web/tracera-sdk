import {
  DiagnosticRegistry,
  TRACERA_CLIENT_EVENT,
  deepFreeze,
  safeAsync,
  safeClone,
  type CommandResult,
  type EventCandidate,
  type ReportNotice,
} from "@tracera/internal-core";
import type { CollectRequestV2 } from "@tracera/protocol";
import type {
  CaptureNotice,
  LocalEventMap,
  LocalEventName,
} from "./types";

const MAX_LOCAL_LISTENERS = 64;

export class BrowserLocalEventBus {
  readonly #diagnostics = new DiagnosticRegistry();
  readonly #debug: boolean;
  readonly #listeners: {
    [K in LocalEventName]: Set<(payload: LocalEventMap[K]) => void>;
  } = {
    status: new Set(),
    diagnostic: new Set(),
    capture: new Set(),
    report: new Set(),
    "view-change": new Set(),
    "session-change": new Set(),
  };

  #dispatching = false;

  constructor(debug: boolean) {
    this.#debug = debug;
  }

  /** True while a host listener runs; its console output must not re-enter capture. */
  get isDispatching(): boolean {
    return this.#dispatching;
  }

  emit<K extends LocalEventName>(name: K, payload: LocalEventMap[K]): void {
    for (const listener of this.#listeners[name]) {
      safeAsync(() => {
        const outer = this.#dispatching;
        this.#dispatching = true;
        try {
          return listener(payload);
        } finally {
          this.#dispatching = outer;
        }
      });
    }
  }

  emitReport(request: Readonly<CollectRequestV2>): void {
    if (this.#listeners.report.size === 0) return;
    const notice: ReportNotice = Object.freeze({
      request: deepFreeze(safeClone(request)),
    });
    this.emit(TRACERA_CLIENT_EVENT.REPORT, notice);
  }

  warn(code: string, message?: string): void {
    const diagnostic = this.#diagnostics.record(code, message);
    this.emit("diagnostic", diagnostic);
    if (this.#debug) console.warn(`[Tracera:${code}]`, message ?? "");
  }

  notifyCapture(
    event: Readonly<{ type: EventCandidate["type"]; name: string }>,
    result: CommandResult,
  ): CommandResult {
    const notice: CaptureNotice = Object.freeze({
      outcome: result.status,
      type: event.type,
      name: String(event.name).slice(0, 120),
      ...(result.status === "accepted" && result.eventId
        ? { eventId: result.eventId }
        : {}),
      ...(result.status === "dropped" || result.status === "rejected"
        ? { reason: result.reason }
        : {}),
    });
    this.emit("capture", notice);
    return result;
  }

  on<K extends LocalEventName>(
    name: K,
    listener: (payload: LocalEventMap[K]) => void,
  ): () => void {
    const listeners = this.#listeners[name];
    if (!listeners || typeof listener !== "function") {
      this.warn("LOCAL_LISTENER_INVALID");
      return () => undefined;
    }
    if (listeners.size >= MAX_LOCAL_LISTENERS) {
      this.warn("LOCAL_LISTENER_LIMIT", name);
      return () => undefined;
    }
    listeners.add(listener);
    return () => this.off(name, listener);
  }

  off<K extends LocalEventName>(
    name: K,
    listener: (payload: LocalEventMap[K]) => void,
  ): void {
    this.#listeners[name]?.delete(listener);
  }

  diagnosticsSnapshot() {
    return this.#diagnostics.snapshot();
  }

  clearAll(): void {
    for (const listeners of Object.values(this.#listeners)) {
      listeners.clear();
    }
  }
}
