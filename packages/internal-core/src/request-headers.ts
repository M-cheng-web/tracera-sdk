import { utf8ByteLength } from "@tracera/protocol";

export type SdkRequestKind =
  | "collect"
  | "artifact_ticket"
  | "artifact_upload"
  | "artifact_complete";

export type SdkRequestMethod = "POST" | "PUT";

export type ResolveRequestHeadersContext = Readonly<{
  kind: SdkRequestKind;
  url: string;
  method: SdkRequestMethod;
  defaultHeaders: Readonly<Record<string, string>>;
}>;

export type ResolveRequestHeaders = (
  context: ResolveRequestHeadersContext,
) => Record<string, string>;

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u;
const MAX_HEADER_COUNT = 32;
const MAX_HEADER_VALUE_BYTES = 8 * 1024;
const MAX_HEADER_BYTES = 32 * 1024;
const INVALID_HEADER_VALUE = /[\u0000-\u001F\u007F]/u;

function normalizeHeaders(value: unknown): Readonly<Record<string, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("SDK_REQUEST_HEADERS_INVALID");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("SDK_REQUEST_HEADERS_INVALID");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_HEADER_COUNT) {
    throw new TypeError("SDK_REQUEST_HEADERS_LIMIT");
  }
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  let totalBytes = 0;
  for (const [rawName, rawValue] of entries) {
    if (!HEADER_NAME.test(rawName) || typeof rawValue !== "string") {
      throw new TypeError("SDK_REQUEST_HEADERS_INVALID");
    }
    const name = rawName.toLowerCase();
    if (
      Object.prototype.hasOwnProperty.call(result, name) ||
      INVALID_HEADER_VALUE.test(rawValue)
    ) {
      throw new TypeError("SDK_REQUEST_HEADERS_INVALID");
    }
    const valueBytes = utf8ByteLength(rawValue);
    if (valueBytes > MAX_HEADER_VALUE_BYTES) {
      throw new TypeError("SDK_REQUEST_HEADER_VALUE_LIMIT");
    }
    totalBytes += utf8ByteLength(name) + valueBytes;
    if (totalBytes > MAX_HEADER_BYTES) {
      throw new TypeError("SDK_REQUEST_HEADERS_LIMIT");
    }
    result[name] = rawValue;
  }
  return Object.freeze(result);
}

export function resolveFinalRequestHeaders(options: Readonly<{
  kind: SdkRequestKind;
  url: string;
  method: SdkRequestMethod;
  defaultHeaders: Readonly<Record<string, string>>;
  hook?: ResolveRequestHeaders | undefined;
  diagnostic?: ((code: string, message?: string) => void) | undefined;
}>): Readonly<Record<string, string>> | null {
  try {
    const defaultHeaders = normalizeHeaders(options.defaultHeaders);
    if (!options.hook) return defaultHeaders;
    const resolved = options.hook(
      Object.freeze({
        kind: options.kind,
        url: options.url,
        method: options.method,
        defaultHeaders,
      }),
    );
    if (
      resolved &&
      typeof resolved === "object" &&
      "then" in resolved &&
      typeof (resolved as { then?: unknown }).then === "function"
    ) {
      throw new TypeError("SDK_REQUEST_HEADERS_ASYNC_UNSUPPORTED");
    }
    return normalizeHeaders(resolved);
  } catch {
    options.diagnostic?.(
      "REQUEST_HEADERS_HOOK_FAILED",
      "The SDK request was cancelled because its final headers were invalid.",
    );
    return null;
  }
}
