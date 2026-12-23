import {
  resolveCheckRequestClassification,
  resolveDefaultHttpClassification,
  resolveHttpClassificationAfterHookFailure,
  safeMessage,
  withTimeout,
  type EventCandidate,
  type HttpRequestClassification,
  type RuntimeContextSnapshot,
} from "@tracera/internal-core";
import {
  sanitizeUrl,
  type HttpTransportState,
} from "@tracera/protocol";
import type { CheckRequest, CheckRequestContext } from "../types";

const ALLOWED_HOOK_CONTENT_TYPES = [
  "application/json",
  "application/problem+json",
  "text/plain",
] as const;
const MAX_CHECK_REQUEST_CONCURRENCY = 20;
const MAX_RESPONSE_BODY_BYTES = 64 * 1024;
const MAX_PENDING_HTTP_FACTS = 200;

function nowMonotonic(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function canSafelyCloneResponseForHook(response: Response): boolean {
  if (
    !response ||
    response.bodyUsed ||
    response.type === "opaque" ||
    response.type === "opaqueredirect" ||
    typeof response.clone !== "function" ||
    response.body?.locked
  ) {
    return false;
  }
  let contentType: string | undefined;
  try {
    contentType = response.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase();
  } catch {
    return false;
  }
  if (
    !contentType ||
    !ALLOWED_HOOK_CONTENT_TYPES.includes(
      contentType as (typeof ALLOWED_HOOK_CONTENT_TYPES)[number],
    )
  ) {
    return false;
  }
  try {
    const rawLength = response.headers.get("content-length");
    if (rawLength !== null && rawLength !== undefined && rawLength !== "") {
      const parsed = Number(rawLength);
      if (Number.isFinite(parsed) && parsed > MAX_RESPONSE_BODY_BYTES) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

async function readClonedResponseBody(clone: Response): Promise<string | null> {
  if (!clone.body) return null;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = clone.body.getReader();
  } catch {
    return null;
  }
  const decoder = new TextDecoder();
  let bytes = 0;
  let result = "";
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_RESPONSE_BODY_BYTES) return null;
      result += decoder.decode(part.value, { stream: true });
    }
    result += decoder.decode();
    return result;
  } catch {
    return null;
  } finally {
    // Cancellation is cleanup only. Some stream implementations settle it
    // after the producer reacts, so awaiting it would consume the hook budget.
    void reader.cancel().catch(() => undefined);
  }
}

function requestInfo(
  input: RequestInfo | URL,
  init?: RequestInit,
): { url: string; method: string } {
  if (typeof Request !== "undefined" && input instanceof Request) {
    return {
      url: input.url,
      method: String(init?.method ?? input.method ?? "GET").toUpperCase(),
    };
  }
  return {
    url: String(input),
    method: String(init?.method ?? "GET").toUpperCase(),
  };
}

function boundedXhrBody(xhr: XMLHttpRequest): string | null {
  let contentType: string | null = null;
  try {
    contentType =
      xhr
        .getResponseHeader("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase() ?? null;
  } catch {
    return null;
  }
  if (
    !contentType ||
    !ALLOWED_HOOK_CONTENT_TYPES.includes(
      contentType as (typeof ALLOWED_HOOK_CONTENT_TYPES)[number],
    )
  ) {
    return null;
  }
  try {
    if (xhr.responseType !== "" && xhr.responseType !== "text") return null;
    const value = xhr.responseText;
    return new TextEncoder().encode(value).byteLength <= MAX_RESPONSE_BODY_BYTES
      ? value
      : null;
  } catch {
    return null;
  }
}

function readFetchRequestHeader(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): (name: string) => string | null {
  const map = new Map<string, string>();
  const ingest = (headers: HeadersInit | Headers | undefined) => {
    if (!headers) return;
    try {
      if (typeof Headers !== "undefined" && headers instanceof Headers) {
        headers.forEach((value, key) => {
          map.set(key.toLowerCase(), value);
        });
      } else if (Array.isArray(headers)) {
        for (const pair of headers) {
          if (Array.isArray(pair) && pair.length >= 2) {
            map.set(String(pair[0]).toLowerCase(), String(pair[1]));
          }
        }
      } else if (typeof headers === "object") {
        for (const [key, value] of Object.entries(headers)) {
          if (value !== undefined && value !== null) {
            map.set(key.toLowerCase(), String(value));
          }
        }
      }
    } catch {
      // Ignore header inspection errors on exotic Request objects.
    }
  };
  if (typeof Request !== "undefined" && input instanceof Request) {
    ingest(input.headers);
  }
  if (init?.headers) {
    ingest(init.headers);
  }
  return (name: string) => map.get(name.toLowerCase()) ?? null;
}

type RawHttpFact = Readonly<{
  url: string;
  method: string;
  status: number | null;
  durationMs: number;
  transportState: HttpTransportState;
  getResponseHeader: (name: string) => string | null;
  getRequestHeader?: (name: string) => string | null;
  readBody: () => Promise<string | null>;
  cleanupBody?: () => void;
  occurredAt: number;
  context: RuntimeContextSnapshot;
  responseSize?: number;
}>;

export function installHttpCollector(options: Readonly<{
  checkRequest?: CheckRequest;
  isInternalUrl: (url: string) => boolean;
  captureContext: () => RuntimeContextSnapshot;
  emit: (candidate: EventCandidate, context: RuntimeContextSnapshot) => void;
  onBreadcrumb?: (fact: Readonly<{
    method: string;
    url: string;
    status: number | null;
    durationMs: number;
    outcome: "success" | "failure";
    occurredAt: number;
  }>) => void;
  warn: (code: string, message?: string) => void;
}>): () => void {
  let active = true;
  let activeChecks = 0;
  let reportTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingFacts: RawHttpFact[] = [];

  const classify = async (
    context: CheckRequestContext,
    getRequestHeader?: (name: string) => string | null,
  ): Promise<HttpRequestClassification> => {
    const defaults = resolveDefaultHttpClassification({
      ...context,
      ...(getRequestHeader ? { getRequestHeader } : {}),
    });
    if (!options.checkRequest) {
      return defaults;
    }
    if (activeChecks >= MAX_CHECK_REQUEST_CONCURRENCY) {
      options.warn("CHECK_REQUEST_CONCURRENCY_LIMIT");
      return resolveHttpClassificationAfterHookFailure(defaults);
    }
    activeChecks += 1;
    try {
      const result = await withTimeout(
        async () => options.checkRequest!(context),
        1_000,
      );
      return resolveCheckRequestClassification(result, defaults);
    } catch (error) {
      options.warn("CHECK_REQUEST_FAILED", safeMessage(error));
      return resolveHttpClassificationAfterHookFailure(defaults);
    } finally {
      activeChecks -= 1;
    }
  };

  const report = async (fact: RawHttpFact): Promise<void> => {
    if (!active) return;
    try {
      const classification = await classify(
        {
          url: fact.url,
          method: fact.method,
          status: fact.status,
          transportState: fact.transportState,
          getResponseHeader: fact.getResponseHeader,
          readBody: fact.readBody,
        },
        fact.getRequestHeader,
      );
      if (!active) return;
      options.onBreadcrumb?.({
        method: fact.method,
        url: fact.url,
        status: fact.status,
        durationMs: Math.max(0, Math.round(fact.durationMs)),
        outcome: classification.outcome,
        occurredAt: fact.occurredAt,
      });
      options.emit({
        type: "network",
        name: "http",
        occurredAt: fact.occurredAt,
        data: {
          url: fact.url,
          method: fact.method,
          status: fact.status,
          durationMs: Math.max(0, fact.durationMs),
          transportState: fact.transportState,
          ...classification,
          ...(fact.responseSize !== undefined
            ? { responseSize: fact.responseSize }
            : {}),
        },
      }, fact.context);
    } catch (error) {
      options.warn("HTTP_COLLECTOR_FAILED", safeMessage(error));
    } finally {
      fact.cleanupBody?.();
    }
  };

  const scheduleReport = (fact: RawHttpFact): void => {
    if (!active) {
      fact.cleanupBody?.();
      return;
    }
    if (pendingFacts.length >= MAX_PENDING_HTTP_FACTS) {
      fact.cleanupBody?.();
      options.warn("HTTP_FACT_QUEUE_LIMIT");
      return;
    }
    pendingFacts.push(fact);
    if (reportTimer !== undefined) return;
    reportTimer = setTimeout(() => {
      reportTimer = undefined;
      const facts = pendingFacts.splice(0);
      for (const pending of facts) void report(pending);
    }, 0);
  };

  const originalFetch = window.fetch;
  const patchedFetch: typeof fetch = function (
    this: unknown,
    ...args: Parameters<typeof fetch>
  ): Promise<Response> {
    const [input, init] = args;
    let info: { url: string; method: string } | null = null;
    let sanitized: string | null = null;
    let context: RuntimeContextSnapshot | null = null;
    let started = 0;
    let getRequestHeader: ((name: string) => string | null) | undefined;
    try {
      info = requestInfo(input, init);
      sanitized = sanitizeUrl(info.url, location.href);
      const shouldCollect = Boolean(
        sanitized && !options.isInternalUrl(sanitized),
      );
      context = shouldCollect ? options.captureContext() : null;
      if (shouldCollect) {
        getRequestHeader = readFetchRequestHeader(input, init);
      }
      started = nowMonotonic();
    } catch {
      sanitized = null;
      context = null;
      getRequestHeader = undefined;
    }
    const promise = Reflect.apply(originalFetch, this, args);
    if (!sanitized || !context || !info || !promise || typeof promise.then !== "function") {
      return promise;
    }
    const capturedUrl = sanitized;
    const capturedMethod = info.method;
    const capturedContext = context;
    return promise.then(
      (response) => {
        try {
          const occurredAt = Date.now();
          const durationMs = nowMonotonic() - started;
          let contentLength = Number.NaN;
          try {
            const rawLength = response?.headers?.get("content-length");
            if (rawLength !== null && rawLength !== undefined) {
              contentLength = Number(rawLength);
            }
          } catch {
            contentLength = Number.NaN;
          }
          // Synchronously clone BEFORE returning `response` to host code when
          // `checkRequest` is configured and the payload is small & non-streaming,
          // so `readBody()` never races with host `response.json()`/`text()`.
          let clonedResponse: Response | null = null;
          let clonedReadStarted = false;
          if (options.checkRequest && canSafelyCloneResponseForHook(response)) {
            try {
              clonedResponse = response.clone();
            } catch {
              clonedResponse = null;
            }
          }
          let responseBody: Promise<string | null> | undefined;
          scheduleReport({
            url: capturedUrl,
            method: capturedMethod,
            status: typeof response?.status === "number" ? response.status : null,
            durationMs,
            occurredAt,
            context: capturedContext,
            transportState: "completed",
            getResponseHeader: (name) => {
              try {
                return response.headers.get(name);
              } catch {
                return null;
              }
            },
            ...(getRequestHeader ? { getRequestHeader } : {}),
            readBody: () => {
              if (!clonedResponse) return Promise.resolve(null);
              clonedReadStarted = true;
              return (responseBody ??= readClonedResponseBody(clonedResponse));
            },
            cleanupBody: () => {
              if (clonedResponse && !clonedReadStarted) {
                try {
                  void clonedResponse.body?.cancel().catch(() => undefined);
                } catch {
                  // Ignore stream cleanup failures on custom Response mocks.
                }
              }
              clonedResponse = null;
            },
            ...(Number.isFinite(contentLength) && contentLength >= 0
              ? { responseSize: Math.round(contentLength) }
              : {}),
          });
        } catch {
          // Observation failures must never alter the caller's Response.
        }
        return response;
      },
      (error) => {
        try {
          const occurredAt = Date.now();
          const durationMs = nowMonotonic() - started;
          const isAborted =
            init?.signal?.aborted === true ||
            (typeof Request !== "undefined" &&
              input instanceof Request &&
              input.signal?.aborted === true) ||
            (error !== null &&
              typeof error === "object" &&
              (error as { name?: unknown }).name === "AbortError");
          const state: HttpTransportState = isAborted
            ? "aborted"
            : "network_error";
          scheduleReport({
            url: capturedUrl,
            method: capturedMethod,
            status: null,
            durationMs,
            occurredAt,
            context: capturedContext,
            transportState: state,
            getResponseHeader: () => null,
            ...(getRequestHeader ? { getRequestHeader } : {}),
            readBody: async () => null,
          });
        } catch {
          // Observation failures must never swallow or replace the caller's error.
        }
        throw error;
      },
    );
  };
  let fetchPatched = false;
  try {
    window.fetch = patchedFetch;
    fetchPatched = window.fetch === patchedFetch;
  } catch {
    options.warn("FETCH_PATCH_UNAVAILABLE");
  }

  const prototype = XMLHttpRequest.prototype;
  const originalOpen = prototype.open;
  const originalSend = prototype.send;
  const originalSetRequestHeader = prototype.setRequestHeader;
  const xhrCleanups = new Set<() => void>();
  const activeXhrCleanups = new WeakMap<XMLHttpRequest, () => void>();
  const states = new WeakMap<
    XMLHttpRequest,
    {
      method: string;
      url: string;
      started: number;
      context: RuntimeContextSnapshot | null;
      terminal: "aborted" | "timeout" | "network_error" | null;
      requestHeaders: Map<string, string>;
    }
  >();
  function patchedOpen(
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ): void {
    try {
      // Re-opening silently terminates the previous request.
      activeXhrCleanups.get(this)?.();
      states.delete(this);
      const sanitized = sanitizeUrl(String(url), location.href);
      if (sanitized) {
        states.set(this, {
          method: String(method).toUpperCase(),
          url: sanitized,
          started: 0,
          context: null,
          terminal: null,
          requestHeaders: new Map(),
        });
      }
    } catch {
      // The native method reports invalid arguments to the host.
    }
    return Reflect.apply(originalOpen, this, [method, url, ...rest]);
  }
  function patchedSetRequestHeader(
    this: XMLHttpRequest,
    name: string,
    value: string,
  ): void {
    try {
      const state = states.get(this);
      const lower = String(name).toLowerCase();
      if (
        state &&
        (lower === "x-request-id" || lower === "traceparent")
      ) {
        state.requestHeaders.set(lower, String(value));
      }
    } catch {
      // Never interfere with host XHR header setting.
    }
    return Reflect.apply(originalSetRequestHeader, this, [name, value]);
  }
  function patchedSend(
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null,
  ): void {
    const state = states.get(this);
    let removeSdkListeners: (() => void) | null = null;
    if (state && !options.isInternalUrl(state.url)) {
      state.started = nowMonotonic();
      state.context = options.captureContext();
      const aborted = () => {
        state.terminal = "aborted";
      };
      const timedOut = () => {
        state.terminal = "timeout";
      };
      const failed = () => {
        state.terminal = "network_error";
      };
      const done = () => {
        const occurredAt = Date.now();
        const durationMs = nowMonotonic() - state.started;
        const context = state.context;
        let exposedHeaders: Set<string> | undefined;
        removeSdkListeners?.();
        if (!context) return;
        try {
          const transportState: HttpTransportState =
            this.status === 0
              ? (state.terminal ?? "network_error")
              : "completed";
          scheduleReport({
            url: state.url,
            method: state.method,
            status: this.status > 0 ? this.status : null,
            durationMs,
            occurredAt,
            context,
            transportState,
            getResponseHeader: (name) => {
              try {
                // Browsers log an error for every unexposed cross-origin header.
                exposedHeaders ??= new Set(
                  this.getAllResponseHeaders()
                    .split(/\r?\n/u)
                    .map((line) => line.split(":", 1)[0]!.trim().toLowerCase()),
                );
                if (!exposedHeaders.has(name.toLowerCase())) return null;
                return this.getResponseHeader(name);
              } catch {
                return null;
              }
            },
            getRequestHeader: (name) =>
              state.requestHeaders.get(name.toLowerCase()) ?? null,
            readBody: async () => boundedXhrBody(this),
          });
        } catch (error) {
          options.warn("XHR_COLLECTOR_FAILED", safeMessage(error));
        }
      };
      removeSdkListeners = () => {
        this.removeEventListener("loadend", done);
        this.removeEventListener("abort", aborted);
        this.removeEventListener("timeout", timedOut);
        this.removeEventListener("error", failed);
        activeXhrCleanups.delete(this);
        if (removeSdkListeners) xhrCleanups.delete(removeSdkListeners);
      };
      xhrCleanups.add(removeSdkListeners);
      activeXhrCleanups.set(this, removeSdkListeners);
      this.addEventListener("abort", aborted);
      this.addEventListener("timeout", timedOut);
      this.addEventListener("error", failed);
      this.addEventListener("loadend", done);
    }
    try {
      return Reflect.apply(originalSend, this, [body]);
    } catch (error) {
      removeSdkListeners?.();
      throw error;
    }
  }
  prototype.open = patchedOpen as typeof XMLHttpRequest.prototype.open;
  prototype.send = patchedSend;
  prototype.setRequestHeader = patchedSetRequestHeader;

  return () => {
    active = false;
    if (reportTimer !== undefined) clearTimeout(reportTimer);
    reportTimer = undefined;
    pendingFacts.length = 0;
    for (const cleanup of [...xhrCleanups]) cleanup();
    xhrCleanups.clear();
    if (fetchPatched && window.fetch === patchedFetch) {
      try {
        window.fetch = originalFetch;
      } catch {
        /* isolated */
      }
    }
    if (prototype.open === patchedOpen) prototype.open = originalOpen;
    if (prototype.send === patchedSend) prototype.send = originalSend;
    if (prototype.setRequestHeader === patchedSetRequestHeader) {
      prototype.setRequestHeader = originalSetRequestHeader;
    }
  };
}
