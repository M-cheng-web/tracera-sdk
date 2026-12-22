import type {
  HttpOutcome,
  HttpOutcomeSource,
  HttpTransportState,
} from "@tracera/protocol";
import type { CheckRequestResult } from "./types";

const MAX_CORRELATION_CHARACTERS = 300;
const MAX_MESSAGE_CHARACTERS = 300;
const INVALID_TEXT_CHARACTER = /[\u0000-\u001F\u007F]/u;

export type HttpRequestClassification = Readonly<{
  outcome: HttpOutcome;
  outcomeSource: HttpOutcomeSource;
  outcomeMessage?: string;
  requestId?: string;
  traceId?: string;
}>;

function canonicalText(
  value: unknown,
  maximum: number,
  overflow: "reject" | "truncate",
): string | undefined {
  if (typeof value !== "string") {
    throw new TypeError("CHECK_REQUEST_TEXT_INVALID");
  }
  const normalized = value.trim();
  if (!normalized) return undefined;
  let result = "";
  let count = 0;
  for (const character of normalized) {
    if (count >= maximum) {
      if (overflow === "truncate") return result;
      throw new TypeError("CHECK_REQUEST_TEXT_LIMIT");
    }
    if (INVALID_TEXT_CHARACTER.test(character)) {
      throw new TypeError("CHECK_REQUEST_TEXT_INVALID");
    }
    result += character;
    count += 1;
  }
  return result;
}

function responseCorrelation(value: string | null): string | undefined {
  if (value === null) return undefined;
  try {
    return canonicalText(value, MAX_CORRELATION_CHARACTERS, "reject");
  } catch {
    return undefined;
  }
}

function traceIdFromTraceparent(value: string | null): string | undefined {
  if (!value) return undefined;
  const match = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}(?:-.*)?$/iu.exec(
    value.trim(),
  );
  const traceId = match?.[1]?.toLowerCase();
  return traceId && !/^0{32}$/u.test(traceId) ? traceId : undefined;
}

export function resolveDefaultHttpClassification(input: Readonly<{
  status: number | null;
  transportState: HttpTransportState;
  getResponseHeader: (name: string) => string | null;
  getRequestHeader?: (name: string) => string | null;
}>): HttpRequestClassification {
  const outcome: HttpOutcome =
    input.transportState === "completed" &&
    input.status !== null &&
    input.status >= 200 &&
    input.status <= 399
      ? "success"
      : "failure";
  const requestId =
    responseCorrelation(input.getResponseHeader("x-request-id")) ??
    responseCorrelation(input.getRequestHeader?.("x-request-id") ?? null);
  const traceId =
    traceIdFromTraceparent(input.getResponseHeader("traceparent")) ??
    traceIdFromTraceparent(input.getResponseHeader("traceresponse")) ??
    traceIdFromTraceparent(input.getRequestHeader?.("traceparent") ?? null);
  return Object.freeze({
    outcome,
    outcomeSource: "sdk_default",
    ...(requestId ? { requestId } : {}),
    ...(traceId ? { traceId } : {}),
  });
}

export function resolveCheckRequestClassification(
  value: unknown,
  defaults: HttpRequestClassification,
): HttpRequestClassification {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("CHECK_REQUEST_INVALID");
  }
  const result = value as CheckRequestResult;
  if (result.outcome !== "success" && result.outcome !== "failure") {
    throw new TypeError("CHECK_REQUEST_INVALID");
  }
  const outcomeMessage =
    result.message === undefined
      ? undefined
      : canonicalText(result.message, MAX_MESSAGE_CHARACTERS, "truncate");
  const requestId =
    result.requestId === null
      ? undefined
      : result.requestId === undefined
        ? defaults.requestId
        : canonicalText(
            result.requestId,
            MAX_CORRELATION_CHARACTERS,
            "reject",
          );
  const traceId =
    result.traceId === null
      ? undefined
      : result.traceId === undefined
        ? defaults.traceId
        : canonicalText(
            result.traceId,
            MAX_CORRELATION_CHARACTERS,
            "reject",
          );
  return Object.freeze({
    outcome: result.outcome,
    outcomeSource: "check_request",
    ...(outcomeMessage ? { outcomeMessage } : {}),
    ...(requestId ? { requestId } : {}),
    ...(traceId ? { traceId } : {}),
  });
}

export function resolveHttpClassificationAfterHookFailure(
  defaults: HttpRequestClassification,
): HttpRequestClassification {
  return Object.freeze({
    ...defaults,
    outcomeSource: "sdk_default_after_hook_failure",
  });
}
