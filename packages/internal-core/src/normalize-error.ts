import {
  parsePortableHttpUrl,
  sanitizeUrl,
  type ErrorCauseV2,
  type JsErrorFrameV2,
  type JsonObject,
  type JsonValue,
} from "@tracera/protocol";
import { boundedText, stripControlChars } from "./utils";

const MAX_MESSAGE = 2_000;
const MAX_STACK = 16_000;
const MAX_CAUSES = 3;
const MAX_FRAMES = 64;
const MAX_BUNDLE_PATH = 1_000;
const MAX_FUNCTION_NAME = 300;
const MAX_DEBUG_ID = 120;

const V8_FRAME_WITH_FN =
  /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+?):(\d+):(\d+)\)\s*$/u;
const V8_FRAME_BARE =
  /^\s*at\s+(?:async\s+)?([^()\s]+):(\d+):(\d+)\s*$/u;
const JSC_FRAME =
  /^\s*(?:(.*?)@)?([^@\s()]+):(\d+):(\d+)\s*$/u;

const truncate = boundedText;
const MAX_SERIALIZED_NODES = 500;

function safeString(value: unknown, fallback: string): string {
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

function isError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function safeJsonValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  budget: { nodes: number },
): JsonValue {
  budget.nodes -= 1;
  if (budget.nodes < 0) return "[Truncated]";
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return typeof value === "string" ? truncate(value, 1_000) : value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : safeString(value, "[Unserializable]");
  }
  if (typeof value === "bigint" || typeof value === "symbol" || typeof value === "function") {
    return truncate(safeString(value, "[Unserializable]"), 1_000);
  }
  if (value === undefined) return "undefined";
  if (depth >= 4) return "[Truncated]";
  if (typeof value !== "object") {
    return truncate(safeString(value, "[Unserializable]"), 1_000);
  }
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 20).map((entry) => safeJsonValue(entry, depth + 1, seen, budget));
    }
    const result: JsonObject = {};
    for (const key of Object.keys(value).sort().slice(0, 20)) {
      let entry: unknown;
      try {
        entry = Reflect.get(value, key);
      } catch {
        entry = "[Thrown getter]";
      }
      result[truncate(key, 120)] = safeJsonValue(entry, depth + 1, seen, budget);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export function safeSerializeUnknown(value: unknown): string {
  try {
    const serialized = JSON.stringify(
      safeJsonValue(value, 0, new WeakSet(), { nodes: MAX_SERIALIZED_NODES }),
    );
    return truncate(
      serialized ?? safeString(value, "[Unserializable]"),
      MAX_MESSAGE,
    );
  } catch {
    return truncate(safeString(value, "[Unserializable]"), MAX_MESSAGE);
  }
}

function readCause(error: Error): unknown {
  try {
    return Reflect.get(error, "cause");
  } catch {
    return undefined;
  }
}

function readErrorText(
  error: Error,
  key: "name" | "message",
  fallback: string,
  maximum: number,
): string {
  try {
    const value = Reflect.get(error, key);
    return truncate(
      typeof value === "string" ? value : safeString(value, fallback),
      maximum,
    );
  } catch {
    return fallback;
  }
}

function readErrorStack(error: Error): string | undefined {
  try {
    const value = Reflect.get(error, "stack");
    return typeof value === "string" && value
      ? truncate(value, MAX_STACK)
      : undefined;
  } catch {
    return undefined;
  }
}

function canonicalOptionalText(
  value: unknown,
  maximum: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = stripControlChars(value).trim();
  if (!cleaned) return undefined;
  return truncate(cleaned, maximum);
}

function stripQueryAndFragment(input: string): string {
  const hashIndex = input.indexOf("#");
  const withoutHash = hashIndex >= 0 ? input.slice(0, hashIndex) : input;
  const queryIndex = withoutHash.indexOf("?");
  return queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
}

export function normalizeBundlePath(
  rawFile: string,
  baseUrl?: string,
): string | undefined {
  const cleaned = canonicalOptionalText(rawFile, MAX_BUNDLE_PATH);
  if (!cleaned) return undefined;
  const withoutQuery = stripQueryAndFragment(cleaned);
  if (!withoutQuery) return undefined;
  let candidate = withoutQuery;
  const httpUrl = parsePortableHttpUrl(withoutQuery, baseUrl);
  if (httpUrl) {
    candidate = httpUrl.pathname;
  } else {
    const schemeIndex = candidate.indexOf("://");
    if (schemeIndex >= 0) {
      const afterScheme = candidate.slice(schemeIndex + 3);
      const slashIndex = afterScheme.indexOf("/");
      candidate = slashIndex >= 0 ? afterScheme.slice(slashIndex) : afterScheme;
    }
  }
  const normalized = candidate
    .replace(/\\/gu, "/")
    .replace(/^(?:\.\/|\/)+/u, "");
  return canonicalOptionalText(normalized, MAX_BUNDLE_PATH);
}

function sanitizeFrameFile(
  rawFile: string,
  baseUrl?: string,
): string | undefined {
  const cleaned = canonicalOptionalText(rawFile, MAX_BUNDLE_PATH);
  if (!cleaned) return undefined;
  const sanitizedHttp = sanitizeUrl(cleaned, baseUrl);
  if (sanitizedHttp) return truncate(sanitizedHttp, MAX_BUNDLE_PATH);
  return canonicalOptionalText(stripQueryAndFragment(cleaned), MAX_BUNDLE_PATH);
}

function parseSingleStackLine(
  line: string,
): { functionName?: string; rawFile: string; line: number; column: number } | null {
  let rawFunction: string | undefined;
  let rawFile = "";
  let rawLine = "";
  let rawColumn = "";

  const v8WithFn = V8_FRAME_WITH_FN.exec(line);
  if (v8WithFn) {
    rawFunction = v8WithFn[1];
    rawFile = v8WithFn[2] ?? "";
    rawLine = v8WithFn[3] ?? "";
    rawColumn = v8WithFn[4] ?? "";
  } else {
    const v8Bare = V8_FRAME_BARE.exec(line);
    if (v8Bare) {
      rawFile = v8Bare[1] ?? "";
      rawLine = v8Bare[2] ?? "";
      rawColumn = v8Bare[3] ?? "";
    } else {
      const jsc = JSC_FRAME.exec(line);
      if (!jsc) return null;
      const hasAt = line.includes("@");
      const candidateFile = jsc[2] ?? "";
      if (
        !hasAt &&
        !/^(?:https?:\/\/|\/|\.\/|\.\.\/|appservice:\/\/|usr:\/\/|file\x3a\/\/)/iu.test(
          candidateFile,
        )
      ) {
        return null;
      }
      rawFunction = jsc[1];
      rawFile = candidateFile;
      rawLine = jsc[3] ?? "";
      rawColumn = jsc[4] ?? "";
    }
  }

  const lineNumber = Number(rawLine);
  const columnNumber = Number(rawColumn);
  if (
    !rawFile ||
    rawFile === "<anonymous>" ||
    rawFile === "native" ||
    !Number.isSafeInteger(lineNumber) ||
    lineNumber < 1 ||
    !Number.isSafeInteger(columnNumber) ||
    columnNumber < 0
  ) {
    return null;
  }

  const functionName = canonicalOptionalText(
    rawFunction?.replace(/^new\s+/u, ""),
    MAX_FUNCTION_NAME,
  );
  return {
    ...(functionName ? { functionName } : {}),
    rawFile,
    line: lineNumber,
    column: columnNumber,
  };
}

function httpOrigin(file: string | undefined, baseUrl?: string): string | undefined {
  return file ? parsePortableHttpUrl(file, baseUrl)?.origin : undefined;
}

type DebugIdIndex = Readonly<{
  byExact: Map<string, string>;
  byBundlePath: Map<string, Readonly<{ debugId: string; origin?: string }>>;
  byBasename: Map<string, string | null>;
}>;

/** Path-only matches must never attribute a third-party file to an app bundle. */
function findDebugId(
  index: DebugIdIndex,
  file: string | undefined,
  bundlePath: string | undefined,
  baseUrl?: string,
): string | undefined {
  const exact = file ? index.byExact.get(file) : undefined;
  if (exact || !bundlePath) return exact;
  const origin = httpOrigin(file, baseUrl);
  const byPath = index.byBundlePath.get(bundlePath);
  if (byPath && (!origin || !byPath.origin || byPath.origin === origin)) {
    return byPath.debugId;
  }
  if (origin && origin !== httpOrigin(baseUrl)) return undefined;
  const basename = bundlePath.split("/").pop();
  return (basename && index.byBasename.get(basename)) || undefined;
}

function collectDebugIdIndex(baseUrl?: string): DebugIdIndex {
  const byExact = new Map<string, string>();
  const byBundlePath = new Map<
    string,
    Readonly<{ debugId: string; origin?: string }>
  >();
  const byBasename = new Map<string, string | null>();
  const register = (key: string, debugId: string) => {
    const sanitizedFile = sanitizeFrameFile(key, baseUrl);
    if (sanitizedFile && !byExact.has(sanitizedFile)) {
      byExact.set(sanitizedFile, debugId);
    }
    const bundlePath = normalizeBundlePath(key, baseUrl);
    if (bundlePath) {
      if (!byBundlePath.has(bundlePath)) {
        const origin = httpOrigin(key);
        byBundlePath.set(bundlePath, { debugId, ...(origin ? { origin } : {}) });
      }
      const basename = bundlePath.split("/").pop();
      if (basename) {
        const existing = byBasename.get(basename);
        if (existing === undefined) byBasename.set(basename, debugId);
        else if (existing !== debugId) byBasename.set(basename, null);
      }
    }
  };

  const sources: unknown[] = [];
  try {
    const g = globalThis as Record<string, unknown>;
    if (g.__TRACERA_DEBUG_IDS__ && typeof g.__TRACERA_DEBUG_IDS__ === "object") {
      sources.push(g.__TRACERA_DEBUG_IDS__);
    }
    if (g._debugIds && typeof g._debugIds === "object") {
      sources.push(g._debugIds);
    }
  } catch {
    return { byExact, byBundlePath, byBasename };
  }

  for (const source of sources) {
    let entries: Array<[string, unknown]>;
    try {
      entries = Object.entries(source as Record<string, unknown>);
    } catch {
      continue;
    }
    for (const [rawKey, rawValue] of entries) {
      const debugId = canonicalOptionalText(rawValue, MAX_DEBUG_ID);
      if (!debugId || !rawKey) continue;
      if (rawKey.includes("\n")) {
        for (const line of rawKey.split(/\r?\n/u).slice(0, 16)) {
          const parsed = parseSingleStackLine(line);
          if (parsed) {
            register(parsed.rawFile, debugId);
            break;
          }
        }
      } else {
        register(rawKey, debugId);
      }
    }
  }

  return { byExact, byBundlePath, byBasename };
}

export function lookupJsDebugId(
  fileOrUrl: string | undefined,
  bundlePath?: string,
  baseUrl?: string,
): string | undefined {
  if (!fileOrUrl && !bundlePath) return undefined;
  const index = collectDebugIdIndex(baseUrl);
  return findDebugId(
    index,
    fileOrUrl ? sanitizeFrameFile(fileOrUrl, baseUrl) : undefined,
    bundlePath ?? (fileOrUrl ? normalizeBundlePath(fileOrUrl, baseUrl) : undefined),
    baseUrl,
  );
}

export function extractJsErrorFrames(
  stack: string | undefined,
  baseUrl?: string,
): readonly JsErrorFrameV2[] {
  if (!stack) return Object.freeze([]);
  const index = collectDebugIdIndex(baseUrl);
  const frames: JsErrorFrameV2[] = [];
  for (const line of stack.split(/\r?\n/u)) {
    if (frames.length >= MAX_FRAMES) break;
    const parsed = parseSingleStackLine(line);
    if (!parsed) continue;
    const file = sanitizeFrameFile(parsed.rawFile, baseUrl);
    const bundlePath = normalizeBundlePath(parsed.rawFile, baseUrl);
    const debugId = findDebugId(index, file, bundlePath, baseUrl);
    frames.push(
      Object.freeze({
        ...(file ? { file } : {}),
        ...(bundlePath ? { bundlePath } : {}),
        ...(parsed.functionName ? { functionName: parsed.functionName } : {}),
        line: parsed.line,
        column: parsed.column,
        ...(debugId ? { debugId } : {}),
      }),
    );
  }
  return Object.freeze(frames);
}

export function resolveJsErrorDebugMetadata(
  stack: string | undefined,
  options: Readonly<{
    baseUrl?: string;
    explicitFile?: string;
    explicitLine?: number;
    explicitColumn?: number;
    /** Top-level location already chosen from the stack; metadata must match it. */
    primaryLocation?: Readonly<{ sourceUrl: string; line: number; column: number }>;
  }> = {},
): Readonly<{
  bundlePath?: string;
  debugId?: string;
  frames?: readonly JsErrorFrameV2[];
}> {
  const parsedFrames = [...extractJsErrorFrames(stack, options.baseUrl)];
  const explicitFile = options.explicitFile
    ? sanitizeFrameFile(options.explicitFile, options.baseUrl)
    : undefined;
  const explicitBundlePath = options.explicitFile
    ? normalizeBundlePath(options.explicitFile, options.baseUrl)
    : undefined;
  const explicitDebugId = lookupJsDebugId(
    explicitFile ?? options.explicitFile,
    explicitBundlePath,
    options.baseUrl,
  );

  if (
    parsedFrames.length === 0 &&
    (explicitFile || explicitBundlePath) &&
    Number.isSafeInteger(options.explicitLine) &&
    Number(options.explicitLine) >= 1
  ) {
    const col =
      Number.isSafeInteger(options.explicitColumn) &&
      Number(options.explicitColumn) >= 0
        ? Number(options.explicitColumn)
        : 0;
    const file = explicitFile;
    parsedFrames.push(
      Object.freeze({
        ...(file ? { file } : {}),
        ...(explicitBundlePath ? { bundlePath: explicitBundlePath } : {}),
        line: Number(options.explicitLine),
        column: col,
        ...(explicitDebugId ? { debugId: explicitDebugId } : {}),
      }),
    );
  }

  // Top-level fields all describe one frame. Other frames keep their own ids.
  const location = options.primaryLocation;
  const primaryFrame =
    (location &&
      parsedFrames.find(
        (frame) =>
          frame.file === location.sourceUrl &&
          frame.line === location.line &&
          frame.column === location.column,
      )) ||
    parsedFrames[0];
  const hasExplicitSource = Boolean(explicitFile || explicitBundlePath);
  const bundlePath = hasExplicitSource
    ? explicitBundlePath
    : primaryFrame?.bundlePath;
  const debugId = hasExplicitSource ? explicitDebugId : primaryFrame?.debugId;

  return Object.freeze({
    ...(bundlePath ? { bundlePath } : {}),
    ...(debugId ? { debugId } : {}),
    ...(parsedFrames.length > 0 ? { frames: Object.freeze(parsedFrames) } : {}),
  });
}

function causeEntry(value: unknown): ErrorCauseV2 {
  if (isError(value)) {
    const stack = readErrorStack(value);
    const rawName = stripControlChars(
      readErrorText(value, "name", "Error", 160),
    ).trim();
    return Object.freeze({
      errorName: rawName || "Error",
      message: readErrorText(
        value,
        "message",
        "[Unreadable error message]",
        MAX_MESSAGE,
      ),
      ...(stack ? { stack } : {}),
    });
  }
  return Object.freeze({
    errorName: "NonErrorThrown",
    message: safeSerializeUnknown(value),
  });
}

export function normalizeErrorValue(error: unknown): Readonly<{
  errorName: string;
  message: string;
  stack?: string;
  causes?: ErrorCauseV2[];
}> {
  if (!isError(error)) {
    if (error && typeof error === "object") {
      try {
        const record = error as Record<string, unknown>;
        const rawMessage = record.message;
        const rawStack = record.stack;
        if (typeof rawMessage === "string" || typeof rawStack === "string") {
          const rawName =
            typeof record.name === "string"
              ? stripControlChars(truncate(record.name, 160)).trim()
              : "";
          const stack =
            typeof rawStack === "string" && rawStack
              ? truncate(rawStack, MAX_STACK)
              : undefined;
          const message =
            typeof rawMessage === "string"
              ? truncate(rawMessage, MAX_MESSAGE)
              : safeSerializeUnknown(error);
          return Object.freeze({
            errorName: rawName || "Error",
            message,
            ...(stack ? { stack } : {}),
          });
        }
      } catch {
        // Fall back to safeSerializeUnknown below.
      }
    }
    return Object.freeze({
      errorName: "NonErrorThrown",
      message: safeSerializeUnknown(error),
    });
  }
  const stack = readErrorStack(error);
  const causes: ErrorCauseV2[] = [];
  const seen = new WeakSet<object>();
  seen.add(error);
  let cause = readCause(error);
  while (cause !== undefined && causes.length < MAX_CAUSES) {
    if (typeof cause === "object" && cause !== null) {
      if (seen.has(cause)) break;
      seen.add(cause);
    }
    causes.push(causeEntry(cause));
    cause = isError(cause) ? readCause(cause) : undefined;
  }
  const rawName = stripControlChars(
    readErrorText(error, "name", "Error", 160),
  ).trim();
  return Object.freeze({
    errorName: rawName || "Error",
    message: readErrorText(
      error,
      "message",
      "[Unreadable error message]",
      MAX_MESSAGE,
    ),
    ...(stack ? { stack } : {}),
    ...(causes.length ? { causes } : {}),
  });
}
