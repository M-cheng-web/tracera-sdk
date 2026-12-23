import {
  resolveCheckRequestClassification,
  resolveDefaultHttpClassification,
  resolveHttpClassificationAfterHookFailure,
  safeMessage,
  stripControlChars,
  withTimeout,
  type CheckRequest,
  type RuntimeContextSnapshot,
} from "@tracera/internal-core";
import { utf8ByteLength, type HttpTransportState } from "@tracera/protocol";
import type {
  MiniAppCoreClient,
  MiniAppHostApi,
  MiniAppRequest,
  MiniAppRequestResult,
  MiniAppRequestReturn,
} from "./types";

const MAX_CHECK_REQUEST_CONCURRENCY = 20;
const MAX_RESPONSE_BYTES = 64 * 1024;
const wrappedRequestFunctions = new WeakSet<(...args: never[]) => unknown>();

function attachHybridTaskMethods<T extends Promise<unknown>>(
  target: T,
  source: unknown,
): T {
  if (!source || typeof source !== "object") return target;
  const record = source as Record<string, unknown>;
  for (const method of [
    "abort",
    "onHeadersReceived",
    "offHeadersReceived",
    "onChunkReceived",
    "offChunkReceived",
  ] as const) {
    const fn = record[method];
    if (typeof fn === "function") {
      try {
        Object.defineProperty(target, method, {
          configurable: true,
          writable: true,
          value: (...args: unknown[]) => fn.apply(source, args),
        });
      } catch {
        /* ignore non-extensible promise */
      }
    }
  }
  return target;
}

function classifyFailureTransportState(result: unknown): HttpTransportState {
  const errMsg =
    result && typeof result === "object" && "errMsg" in result
      ? String((result as { errMsg?: unknown }).errMsg ?? "")
      : result instanceof Error
        ? result.message
        : String(result ?? "");
  const message = errMsg.toLowerCase();
  return message.includes("abort")
    ? "aborted"
    : message.includes("timeout")
      ? "timeout"
      : "network_error";
}

function responseHeader(headers: Record<string, unknown> | undefined) {
  const entries = Object.entries(headers ?? {})
    .filter(([, value]) => value !== null && value !== undefined)
    .map(
      ([name, value]) =>
        [
          stripControlChars(name).toLowerCase(),
          stripControlChars(String(value)),
        ] as const,
    );
  return (name: string): string | null =>
    entries.find(([candidate]) => candidate === name.toLowerCase())?.[1] ??
    null;
}

function responseBody(value: unknown): string | null {
  try {
    const body = JSON.stringify(value);
    return body !== undefined && utf8ByteLength(body) <= MAX_RESPONSE_BYTES
      ? body
      : null;
  } catch {
    return null;
  }
}

export type MiniAppRequestWrapperFact = Readonly<{
  url: string;
  method: string;
  status: number | null;
  durationMs: number;
  transportState: HttpTransportState;
  occurredAt: number;
  outcome: "success" | "failure";
  outcomeSource:
    | "sdk_default"
    | "sdk_default_after_hook_failure"
    | "check_request";
  outcomeMessage?: string;
  requestId?: string;
  traceId?: string;
  context: RuntimeContextSnapshot;
  allowedAtStart: boolean;
}>;

export function createMiniAppRequestWrapper(
  input: Readonly<{
    client?: MiniAppCoreClient;
    api: MiniAppHostApi;
    checkRequest?: CheckRequest;
    now: () => number;
    nowMonotonic?: () => number;
    isActive: () => boolean;
    resolveUrl?: (rawUrl: unknown) => string | null;
    isInternalUrl?: (url: string) => boolean;
    captureContext?: () => RuntimeContextSnapshot;
    shouldCaptureHttp?: (url: string) => boolean;
    onHttpFact?: (fact: MiniAppRequestWrapperFact) => void;
    recordDiagnostic?: (code: string, message?: string) => void;
  }>,
): <T extends MiniAppRequest>(requestFn: T) => T {
  let activeChecks = 0;
  const monotonicNow = input.nowMonotonic ?? input.now;
  const settle = () => ({ monotonic: monotonicNow(), wall: input.now() });
  const captureContextFn =
    input.captureContext ?? (() => input.client!.captureContext());
  const shouldCaptureHttpFn =
    input.shouldCaptureHttp ?? ((url: string) => input.client!.shouldCaptureHttp(url));
  const recordDiagnosticFn =
    input.recordDiagnostic ??
    ((code: string, message?: string) => input.client?.recordDiagnostic(code, message));
  const emitFactFn =
    input.onHttpFact ??
    ((fact: MiniAppRequestWrapperFact) => {
      input.client?.captureHttp(fact);
    });

  const reportRequest = async (
    fact: Readonly<{
      url: string;
      method: string;
      startedAt: number;
      /** Taken when the host settles, before any business callback or hook runs. */
      settledAt: Readonly<{ monotonic: number; wall: number }>;
      frozenContext: RuntimeContextSnapshot;
      result: MiniAppRequestResult;
      requestHeader?: Record<string, unknown>;
      transportState: HttpTransportState;
      allowedAtStart: boolean;
    }>,
  ): Promise<void> => {
    if (!input.isActive() || (input.onHttpFact && !fact.allowedAtStart)) return;
    const status =
      fact.transportState === "completed" &&
      Number.isSafeInteger(fact.result.statusCode)
        ? Number(fact.result.statusCode)
        : null;
    const getResponseHeader = responseHeader(fact.result.header);
    const getRequestHeader = responseHeader(fact.requestHeader);
    const defaults = resolveDefaultHttpClassification({
      status,
      transportState: fact.transportState,
      getResponseHeader,
      getRequestHeader,
    });
    let classification = defaults;
    if (input.checkRequest) {
      if (activeChecks >= MAX_CHECK_REQUEST_CONCURRENCY) {
        recordDiagnosticFn("CHECK_REQUEST_CONCURRENCY_LIMIT");
        classification = resolveHttpClassificationAfterHookFailure(defaults);
      } else {
        activeChecks += 1;
        try {
          const checked = await withTimeout(
            async () =>
              input.checkRequest!({
                url: fact.url,
                method: fact.method,
                status,
                transportState: fact.transportState,
                getResponseHeader,
                readBody: async () => responseBody(fact.result.data),
              }),
            1_000,
          );
          classification = resolveCheckRequestClassification(checked, defaults);
        } catch (error) {
          classification = resolveHttpClassificationAfterHookFailure(defaults);
          recordDiagnosticFn(
            "CHECK_REQUEST_FAILED",
            safeMessage(error),
          );
        } finally {
          activeChecks -= 1;
        }
      }
    }
    if (!input.isActive()) return;
    emitFactFn({
      url: fact.url,
      method: fact.method,
      status,
      durationMs: Math.max(0, Math.round(fact.settledAt.monotonic - fact.startedAt)),
      transportState: fact.transportState,
      occurredAt: fact.settledAt.wall,
      context: fact.frozenContext,
      allowedAtStart: fact.allowedAtStart,
      ...classification,
    });
  };

  return <T extends MiniAppRequest>(requestFn: T): T => {
    if (typeof requestFn !== "function") {
      throw new TypeError("wrapRequest requires a request function");
    }
    if (wrappedRequestFunctions.has(requestFn)) return requestFn;
    const wrapped = function (
      this: unknown,
      requestOptions: Record<string, unknown>,
    ): MiniAppRequestReturn {
      if (!input.isActive() || !requestOptions || typeof requestOptions !== "object") {
        return requestFn.call(this ?? input.api, requestOptions);
      }
      const resolvedUrl = input.resolveUrl
        ? input.resolveUrl(requestOptions.url)
        : stripControlChars(String(requestOptions.url ?? "")).trim();
      if (!resolvedUrl || input.isInternalUrl?.(resolvedUrl)) {
        return requestFn.call(this ?? input.api, requestOptions);
      }
      let startedAt: number;
      let frozenContext: RuntimeContextSnapshot;
      const url = resolvedUrl;
      let method: string;
      let allowedAtStart: boolean;
      try {
        startedAt = monotonicNow();
        // Always capture/rotate session context BEFORE evaluating session-scoped policy.
        frozenContext = captureContextFn();
        method =
          stripControlChars(String(requestOptions.method ?? "GET"))
            .trim()
            .toUpperCase() || "GET";
        allowedAtStart = shouldCaptureHttpFn(url);
      } catch (error) {
        recordDiagnosticFn(
          "REQUEST_INSTRUMENTATION_FAILED",
          safeMessage(error),
        );
        return requestFn.call(this ?? input.api, requestOptions);
      }
      const capturedRequestHeader =
        requestOptions.header && typeof requestOptions.header === "object"
          ? (requestOptions.header as Record<string, unknown>)
          : undefined;
      const schedule = (fact: Parameters<typeof reportRequest>[0]) => {
        void reportRequest({
          ...fact,
          ...(capturedRequestHeader
            ? { requestHeader: capturedRequestHeader }
            : {}),
        }).catch((error) => {
          recordDiagnosticFn(
            "REQUEST_INSTRUMENTATION_FAILED",
            safeMessage(error),
          );
        });
      };

      const hasCallbacks =
        typeof requestOptions.success === "function" ||
        typeof requestOptions.fail === "function" ||
        typeof requestOptions.complete === "function";

      if (!hasCallbacks) {
        // Zero Promise disruption: never inject success/fail when caller passed no callbacks.
        const returned = requestFn.call(this ?? input.api, requestOptions);
        if (
          returned &&
          typeof (returned as PromiseLike<unknown>).then === "function"
        ) {
          const observed = (returned as Promise<unknown>).then(
            (resolved) => {
              try {
                const settledAt = settle();
                if (
                  Array.isArray(resolved) &&
                  resolved.length === 2 &&
                  (resolved[0] === null ||
                    resolved[0] === undefined ||
                    typeof resolved[0] === "object")
                ) {
                  const [tupleError, tupleResult] = resolved as [
                    unknown,
                    MiniAppRequestResult | undefined,
                  ];
                  if (tupleError) {
                    schedule({
                      url,
                      method,
                      startedAt,
                      settledAt,
                      transportState: classifyFailureTransportState(tupleError),
                      frozenContext,
                      result:
                        tupleError && typeof tupleError === "object"
                          ? (tupleError as MiniAppRequestResult)
                          : {},
                      allowedAtStart,
                    });
                  } else {
                    schedule({
                      url,
                      method,
                      startedAt,
                      settledAt,
                      transportState: "completed",
                      frozenContext,
                      result:
                        tupleResult && typeof tupleResult === "object"
                          ? tupleResult
                          : {},
                      allowedAtStart,
                    });
                  }
                } else {
                  schedule({
                    url,
                    method,
                    startedAt,
                    settledAt,
                    transportState: "completed",
                    frozenContext,
                    result:
                      resolved && typeof resolved === "object"
                        ? (resolved as MiniAppRequestResult)
                        : {},
                    allowedAtStart,
                  });
                }
              } catch {
                // Observation failure must never alter caller's resolved value.
              }
              return resolved;
            },
            (error) => {
              try {
                const settledAt = settle();
                schedule({
                  url,
                  method,
                  startedAt,
                  settledAt,
                  transportState: classifyFailureTransportState(error),
                  frozenContext,
                  result:
                    error && typeof error === "object"
                      ? (error as MiniAppRequestResult)
                      : {},
                  allowedAtStart,
                });
              } catch {
                // Observation failure must never alter caller's rejection.
              }
              throw error;
            },
          );
          return attachHybridTaskMethods(observed, returned);
        }
        return returned;
      }

      const success = requestOptions.success;
      const fail = requestOptions.fail;
      return requestFn.call(this ?? input.api, {
        ...requestOptions,
        success(this: unknown, result: MiniAppRequestResult) {
          const settledAt = settle();
          try {
            return typeof success === "function"
              ? success.call(this, result)
              : undefined;
          } finally {
            schedule({
              url,
              method,
              startedAt,
              settledAt,
              transportState: "completed",
              frozenContext,
              result: result && typeof result === "object" ? result : {},
              allowedAtStart,
            });
          }
        },
        fail(this: unknown, result: MiniAppRequestResult) {
          const settledAt = settle();
          try {
            return typeof fail === "function"
              ? fail.call(this, result)
              : undefined;
          } finally {
            schedule({
              url,
              method,
              startedAt,
              settledAt,
              transportState: classifyFailureTransportState(result),
              frozenContext,
              result: result && typeof result === "object" ? result : {},
              allowedAtStart,
            });
          }
        },
      });
    } as unknown as T;
    wrappedRequestFunctions.add(wrapped);
    return wrapped;
  };
}
