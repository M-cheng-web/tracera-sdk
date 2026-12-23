import { TRACERA_PROTOCOL_LIMITS } from "../limits";
import type {
  AppStartKind,
  ErrorSeverity,
  JsonObject,
  JsonSuccessEnvelope,
  JsonValue,
  NativeBinaryImageV2,
  PortableHttpUrl,
  ProtocolIssue,
} from "../types/common";

export class ProtocolValidationError extends Error {
  readonly issues: readonly ProtocolIssue[];

  constructor(issues: readonly ProtocolIssue[]) {
    super("TRACERA_PROTOCOL_VALIDATION_FAILED");
    this.name = "ProtocolValidationError";
    this.issues = Object.freeze([...issues]);
  }
}

export const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
export const SDK_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
export const PLUGIN_NAME = /^[a-z][a-z0-9-]*$/;
export const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,100}$/;

/**
 * Returns the UTF-8 byte length without depending on the browser-only
 * TextEncoder global. Direct MiniApp runtimes do not expose that API
 * consistently, while the wire limits still need to be identical everywhere.
 */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x7f) bytes += 1;
    else if (codePoint <= 0x7ff) bytes += 2;
    else if (codePoint <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

export function fail(field: string, message: string): never {
  throw new ProtocolValidationError([{ field, message }]);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function object(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(field, "must be a plain object");
  return value;
}

export function exact(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
  tolerant = false,
): void {
  if (tolerant) return;
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) fail(`${field}.${key}`, "is not supported");
  }
}

export function text(
  value: unknown,
  field: string,
  maximum: number = TRACERA_PROTOCOL_LIMITS.identifierCharacters,
  pattern?: RegExp,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim() ||
    Array.from(value).length > maximum ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    (pattern && !pattern.test(value))
  ) {
    fail(field, `must be canonical text of at most ${maximum} characters`);
  }
  return value;
}

export function optionalText(
  value: unknown,
  field: string,
  maximum: number = TRACERA_PROTOCOL_LIMITS.identifierCharacters,
): string | undefined {
  return value === undefined ? undefined : text(value, field, maximum);
}

export function boundedString(
  value: unknown,
  field: string,
  maximum: number,
): string {
  if (typeof value !== "string" || Array.from(value).length > maximum) {
    fail(field, `must be a string of at most ${maximum} characters`);
  }
  return value;
}

export function safeInteger(value: unknown, field: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    fail(field, `must be a safe integer >= ${minimum}`);
  }
  return Number(value);
}

export function finite(value: unknown, field: string, minimum?: number): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (minimum !== undefined && value < minimum)
  ) {
    fail(field, "must be a finite number");
  }
  return value;
}

export function positiveFinite(value: unknown, field: string): number {
  const parsed = finite(value, field);
  if (parsed <= 0) fail(field, "must be a positive finite number");
  return parsed;
}

export function optionalDimension(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = safeInteger(value, field);
  if (parsed > 100_000) fail(field, "is too large");
  return parsed;
}

export function severity(value: unknown, field: string): ErrorSeverity {
  if (!new Set(["warning", "error", "fatal"]).has(String(value))) {
    fail(field, "is required and invalid");
  }
  return value as ErrorSeverity;
}

export function ratio(value: unknown, field: string): number {
  const parsed = finite(value, field, 0);
  if (parsed > 1) fail(field, "must be <= 1");
  return parsed;
}

export function appStartKind(value: unknown, field: string): AppStartKind {
  if (!new Set(["cold", "warm", "unknown"]).has(String(value))) {
    fail(field, "is invalid");
  }
  return value as AppStartKind;
}

export function isoDate(value: unknown, field: string): string {
  const parsed = text(value, field, 64);
  if (!Number.isFinite(Date.parse(parsed))) fail(field, "must be an ISO date-time");
  return parsed;
}

export function utf8Bytes(value: string): number {
  return utf8ByteLength(value);
}

export function canonicalJsonBytes(value: unknown): number {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    // Nested too deeply for the engine, circular, or not representable at all.
  }
  if (json === undefined) fail("$value", "must be bounded JSON");
  return utf8Bytes(json);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("$value", "must contain finite numbers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const input = object(value, "$value");
  return `{${Object.keys(input).sort().filter((key) => input[key] !== undefined).map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(input[key])}`,
  ).join(",")}}`;
}

type JsonCloneLimits = Readonly<{
  depth: number;
  keys: number;
  arrayLength: number;
  stringCharacters: number;
}>;

const DEFAULT_JSON_LIMITS: JsonCloneLimits = Object.freeze({
  depth: TRACERA_PROTOCOL_LIMITS.jsonDepth,
  keys: TRACERA_PROTOCOL_LIMITS.jsonKeys,
  arrayLength: TRACERA_PROTOCOL_LIMITS.jsonArrayLength,
  stringCharacters: TRACERA_PROTOCOL_LIMITS.jsonStringCharacters,
});

const STRUCTURED_EVENT_JSON_LIMITS: JsonCloneLimits = Object.freeze({
  depth: TRACERA_PROTOCOL_LIMITS.structuredJsonDepth,
  keys: TRACERA_PROTOCOL_LIMITS.structuredJsonKeys,
  arrayLength: TRACERA_PROTOCOL_LIMITS.structuredJsonArrayLength,
  stringCharacters: TRACERA_PROTOCOL_LIMITS.nativeStackCharacters,
});

const STRUCTURED_EVENT_ENVELOPE_JSON_LIMITS: JsonCloneLimits = Object.freeze({
  ...STRUCTURED_EVENT_JSON_LIMITS,
  depth: STRUCTURED_EVENT_JSON_LIMITS.depth + 1,
});

function cloneJson(
  value: unknown,
  field: string,
  depth = 0,
  counters = { keys: 0 },
  limits: JsonCloneLimits = DEFAULT_JSON_LIMITS,
): JsonValue {
  if (depth > limits.depth) fail(field, "exceeds JSON depth");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(field, "must contain finite numbers");
    return value;
  }
  if (typeof value === "string") {
    if (Array.from(value).length > limits.stringCharacters) {
      fail(field, "contains an oversized string");
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > limits.arrayLength) {
      fail(field, "contains an oversized array");
    }
    return value.map((entry, index) =>
      cloneJson(entry, `${field}[${index}]`, depth + 1, counters, limits),
    );
  }
  const source = object(value, field);
  const result: JsonObject = {};
  for (const [key, entry] of Object.entries(source)) {
    counters.keys += 1;
    if (counters.keys > limits.keys) {
      fail(field, "contains too many keys");
    }
    text(key, `${field} key`, 120);
    // Plain assignment of "__proto__" would replace the prototype instead of adding a key.
    Object.defineProperty(result, key, {
      value: cloneJson(entry, `${field}.${key}`, depth + 1, counters, limits),
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
  return result;
}

export function parseJsonObject(value: unknown, field = "$value"): JsonObject {
  const parsed = cloneJson(value, field, 0, { keys: 0 }, DEFAULT_JSON_LIMITS);
  if (!isPlainObject(parsed)) fail(field, "must be a JSON object");
  return parsed as JsonObject;
}

export function parseStructuredJsonObject(
  value: unknown,
  field = "$value",
): JsonObject {
  const parsed = cloneJson(
    value,
    field,
    0,
    { keys: 0 },
    STRUCTURED_EVENT_JSON_LIMITS,
  );
  if (!isPlainObject(parsed)) fail(field, "must be a JSON object");
  return parsed as JsonObject;
}

export function parseStructuredEventEnvelopeObject(
  value: unknown,
  field = "$value",
): JsonObject {
  const parsed = cloneJson(
    value,
    field,
    0,
    { keys: 0 },
    STRUCTURED_EVENT_ENVELOPE_JSON_LIMITS,
  );
  if (!isPlainObject(parsed)) fail(field, "must be a JSON object");
  return parsed as JsonObject;
}

function fallbackAbsoluteHttpUrl(input: string): PortableHttpUrl | null {
  const match = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?(#.*)?$/iu.exec(input);
  if (!match) return null;
  const protocol = `${match[1]!.toLowerCase()}:` as "http:" | "https:";
  const authority = match[2]!;
  if (/[^\x21-\x7e]/u.test(authority) || authority.includes("\\")) return null;
  const separator = authority.lastIndexOf("@");
  const credentials = separator >= 0 ? authority.slice(0, separator) : "";
  const host = separator >= 0 ? authority.slice(separator + 1) : authority;
  if (!host || (!host.startsWith("[") && host.split(":").length > 2)) return null;
  const credentialSeparator = credentials.indexOf(":");
  const username = credentials
    ? credentialSeparator >= 0
      ? credentials.slice(0, credentialSeparator)
      : credentials
    : "";
  const password = credentialSeparator >= 0 ? credentials.slice(credentialSeparator + 1) : "";
  const pathname = match[3] || "/";
  if (pathname.includes("\\") || /[\u0000-\u0020\u007f]/u.test(pathname)) return null;
  const search = match[4] || "";
  const hash = match[5] || "";
  const origin = `${protocol}//${host.toLowerCase()}`;
  return Object.freeze({
    protocol,
    origin,
    pathname,
    username,
    password,
    search,
    hash,
    href: `${origin}${pathname}${search}${hash}`,
  });
}

/** A small absolute HTTP URL projection for hosts that do not provide URL. */
export function parsePortableHttpUrl(
  input: string,
  base?: string,
): PortableHttpUrl | null {
  if (typeof input !== "string") return null;
  const NativeURL = globalThis.URL;
  if (typeof NativeURL === "function") {
    try {
      const value = base ? new NativeURL(input, base) : new NativeURL(input);
      if (value.protocol !== "http:" && value.protocol !== "https:") return null;
      return Object.freeze({
        protocol: value.protocol,
        origin: value.origin,
        pathname: value.pathname,
        username: value.username,
        password: value.password,
        search: value.search,
        hash: value.hash,
        href: value.toString(),
      });
    } catch {
      return null;
    }
  }

  if (/^https?:\/\//iu.test(input)) return fallbackAbsoluteHttpUrl(input);
  if (!base) return null;
  const parsedBase = fallbackAbsoluteHttpUrl(base);
  if (!parsedBase || /^\/\//u.test(input)) return null;
  const withoutFragment = input.split("#", 1)[0] ?? "";
  const withoutQuery = withoutFragment.split("?", 1)[0] ?? "";
  const directory = parsedBase.pathname.replace(/[^/]*$/u, "");
  const path = withoutQuery.startsWith("/")
    ? withoutQuery
    : `${directory}${withoutQuery}`;
  if (path.split("/").some((segment) => segment === "." || segment === "..")) return null;
  return fallbackAbsoluteHttpUrl(`${parsedBase.origin}${path || parsedBase.pathname}${input.slice(withoutQuery.length)}`);
}

export function sanitizeUrl(input: string, base?: string): string | null {
  const url = parsePortableHttpUrl(input, base);
  if (!url) return null;
  return `${url.origin}${url.pathname}`;
}

export function parseUrl(value: unknown, field: string): string {
  const parsed = text(value, field, TRACERA_PROTOCOL_LIMITS.pageUrlCharacters);
  const url = parsePortableHttpUrl(parsed);
  if (!url) fail(field, "must be an absolute HTTP(S) URL");
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    fail(field, "must be a sanitized absolute HTTP(S) URL");
  }
  return normalizedUrl(url.href, field);
}

export function parseWebSocketUrl(value: unknown, field: string): string {
  const parsed = text(value, field, TRACERA_PROTOCOL_LIMITS.pageUrlCharacters);
  let url: URL;
  try {
    url = new URL(parsed);
  } catch {
    fail(field, "must be an absolute WebSocket URL");
  }
  if (
    !["ws:", "wss:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    fail(field, "must be a canonical absolute WebSocket URL");
  }
  return normalizedUrl(url.toString(), field);
}

/** Percent-encoding can grow a URL; the parsed output must itself stay parseable. */
function normalizedUrl(value: string, field: string): string {
  return text(value, field, TRACERA_PROTOCOL_LIMITS.pageUrlCharacters);
}

export function parseNativeBinaryImages(
  value: unknown,
  field: string,
  tolerant = false,
): readonly NativeBinaryImageV2[] {
  if (!Array.isArray(value) || value.length > 256) {
    fail(field, "must contain at most 256 binary images");
  }
  return Object.freeze(
    value.map((candidate, index) => {
      const imageField = `${field}[${index}]`;
      const img = object(candidate, imageField);
      exact(
        img,
        ["imageId", "arch", "abi", "name", "loadAddress", "sizeBytes", "uuid", "buildId"],
        imageField,
        tolerant,
      );
      const imageId = text(img.imageId, `${imageField}.imageId`, 160);
      const arch = optionalText(img.arch, `${imageField}.arch`, 80);
      const abi = optionalText(img.abi, `${imageField}.abi`, 80);
      const name = optionalText(img.name, `${imageField}.name`, 240);
      const loadAddress =
        img.loadAddress === undefined
          ? undefined
          : text(img.loadAddress, `${imageField}.loadAddress`, 40, /^(?:0x)?[a-fA-F0-9]+$/);
      const sizeBytes =
        img.sizeBytes === undefined
          ? undefined
          : safeInteger(img.sizeBytes, `${imageField}.sizeBytes`, 0);
      const uuid = optionalText(img.uuid, `${imageField}.uuid`, 80);
      const buildId = optionalText(img.buildId, `${imageField}.buildId`, 120);
      return Object.freeze({
        imageId,
        ...(arch === undefined ? {} : { arch }),
        ...(abi === undefined ? {} : { abi }),
        ...(name === undefined ? {} : { name }),
        ...(loadAddress === undefined ? {} : { loadAddress }),
        ...(sizeBytes === undefined ? {} : { sizeBytes }),
        ...(uuid === undefined ? {} : { uuid }),
        ...(buildId === undefined ? {} : { buildId }),
      });
    }),
  );
}

export function parseEnvelopeBase(
  input: Record<string, unknown>,
  success: boolean,
  tolerant = false,
  extraAllowed: readonly string[] = [],
): void {
  exact(
    input,
    [
      "success",
      "message",
      "code",
      "result",
      "timestamp",
      "requestId",
      ...extraAllowed,
    ],
    "$response",
    tolerant,
  );
  if (input.success !== success) fail("$response.success", "is invalid");
  safeInteger(input.timestamp, "$response.timestamp", 1);
  text(input.requestId, "$response.requestId", 160);
}

export function parseSuccessResult<T>(
  value: unknown,
  parser: (result: unknown) => T,
  responseRequestId?: string,
): JsonSuccessEnvelope<T> {
  const input = object(value, "$response");
  parseEnvelopeBase(input, true);
  if (input.message !== "" || input.code !== "SUCCESS") {
    fail("$response", "is not a success envelope");
  }
  if (responseRequestId !== undefined && input.requestId !== responseRequestId) {
    fail("$response.requestId", "does not match x-request-id");
  }
  return Object.freeze({
    success: true,
    message: "",
    code: "SUCCESS",
    result: parser(input.result),
    timestamp: Number(input.timestamp),
    requestId: String(input.requestId),
  });
}
