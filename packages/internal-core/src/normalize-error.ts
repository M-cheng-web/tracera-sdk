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

type DebugIdLineRange = Readonly<{
  startLine: number;
  endLine: number;
  lineOffset: number;
  debugId: string;
  origin?: string;
}>;

type DebugIdIndex = Readonly<{
  byExact: Map<string, string>;
  byBundlePath: Map<string, Readonly<{ debugId: string; origin?: string }>>;
  byBasename: Map<string, string | null>;
  rangesByExact: Map<string, DebugIdLineRange[]>;
  rangesByBundlePath: Map<string, DebugIdLineRange[]>;
}>;

function matchLineRange(
  ranges: readonly DebugIdLineRange[] | undefined,
  line: number,
  origin: string | undefined,
): DebugIdLineRange | undefined {
  if (!ranges || ranges.length === 0 || !Number.isSafeInteger(line) || line < 1) {
    return undefined;
  }
  let best: DebugIdLineRange | undefined;
  for (const candidate of ranges) {
    if (origin && candidate.origin && candidate.origin !== origin) continue;
    if (line < candidate.startLine || line > candidate.endLine) continue;
    if (
      !best ||
      candidate.endLine - candidate.startLine < best.endLine - best.startLine
    ) {
      best = candidate;
    }
  }
  return best;
}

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
  const baseOrigin = httpOrigin(baseUrl);
  const byPath = index.byBundlePath.get(bundlePath);
  if (byPath && (!origin || !byPath.origin || byPath.origin === origin)) {
    return byPath.debugId;
  }
  if (origin && origin !== baseOrigin) return undefined;
  const basename = bundlePath.split("/").pop();
  return (basename && index.byBasename.get(basename)) || undefined;
}

function resolveFrameDebugLocation(
  index: DebugIdIndex,
  file: string | undefined,
  bundlePath: string | undefined,
  line: number,
  baseUrl?: string,
): Readonly<{ debugId?: string; line: number }> {
  const origin = httpOrigin(file, baseUrl);
  const matchedRange =
    (file ? matchLineRange(index.rangesByExact.get(file), line, origin) : undefined) ??
    (bundlePath
      ? matchLineRange(index.rangesByBundlePath.get(bundlePath), line, origin)
      : undefined);
  if (matchedRange) {
    const adjusted = line - matchedRange.lineOffset;
    return {
      debugId: matchedRange.debugId,
      line: adjusted >= 1 ? adjusted : line,
    };
  }
  const bundleRanges = bundlePath ? index.rangesByBundlePath.get(bundlePath) : undefined;
  if (
    origin &&
    bundleRanges &&
    bundleRanges.length > 0 &&
    bundleRanges.every((r) => Boolean(r.origin) && r.origin !== origin)
  ) {
    return { line };
  }
  const debugId = findDebugId(index, file, bundlePath, baseUrl);
  return { ...(debugId ? { debugId } : {}), line };
}

function collectDebugIdIndex(baseUrl?: string): DebugIdIndex {
  const byExact = new Map<string, string>();
  const byBundlePath = new Map<
    string,
    Readonly<{ debugId: string; origin?: string }>
  >();
  const byBasename = new Map<string, string | null>();
  const rangesByExact = new Map<string, DebugIdLineRange[]>();
  const rangesByBundlePath = new Map<string, DebugIdLineRange[]>();
  const pushRange = (
    target: Map<string, DebugIdLineRange[]>,
    key: string,
    range: DebugIdLineRange,
  ) => {
    const list = target.get(key) ?? [];
    if (
      !list.some(
        (existing) =>
          existing.startLine === range.startLine &&
          existing.endLine === range.endLine &&
          existing.debugId === range.debugId,
      )
    ) {
      list.push(range);
      target.set(key, list);
    }
  };
  const register = (key: string, debugId: string) => {
    const sanitizedFile = sanitizeFrameFile(key, baseUrl);
    if (sanitizedFile && !byExact.has(sanitizedFile)) {
      byExact.set(sanitizedFile, debugId);
    }
    const bundlePath = normalizeBundlePath(key, baseUrl);
    if (bundlePath) {
      const origin = httpOrigin(key);
      const existingPath = byBundlePath.get(bundlePath);
      if (!existingPath) {
        byBundlePath.set(bundlePath, { debugId, ...(origin ? { origin } : {}) });
      } else if (
        !existingPath.origin &&
        origin &&
        existingPath.debugId === debugId
      ) {
        byBundlePath.set(bundlePath, { debugId, origin });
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
  let rawRanges: unknown;
  try {
    const g = globalThis as Record<string, unknown>;
    if (g.__TRACERA_DEBUG_IDS__ && typeof g.__TRACERA_DEBUG_IDS__ === "object") {
      sources.push(g.__TRACERA_DEBUG_IDS__);
    }
    if (g._debugIds && typeof g._debugIds === "object") {
      sources.push(g._debugIds);
    }
    rawRanges = g.__TRACERA_DEBUG_ID_RANGES__;
  } catch {
    return { byExact, byBundlePath, byBasename, rangesByExact, rangesByBundlePath };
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

  if (Array.isArray(rawRanges)) {
    for (const item of rawRanges) {
      if (!Array.isArray(item) || item.length < 3) continue;
      const rawStack = typeof item[0] === "string" ? item[0] : "";
      const debugId = canonicalOptionalText(item[1], MAX_DEBUG_ID);
      const buildSnippetLine = Number(item[2]);
      if (
        !rawStack ||
        !debugId ||
        !Number.isSafeInteger(buildSnippetLine) ||
        buildSnippetLine < 1
      ) {
        continue;
      }
      for (const line of rawStack.split(/\r?\n/u).slice(0, 16)) {
        const parsed = parseSingleStackLine(line);
        if (!parsed) continue;
        if (parsed.line >= buildSnippetLine) {
          const lineOffset = parsed.line - buildSnippetLine;
          const startLine = lineOffset + 1;
          const endLine = parsed.line;
          const origin = httpOrigin(parsed.rawFile, baseUrl);
          const range: DebugIdLineRange = Object.freeze({
            startLine,
            endLine,
            lineOffset,
            debugId,
            ...(origin ? { origin } : {}),
          });
          const sanitizedFile = sanitizeFrameFile(parsed.rawFile, baseUrl);
          if (sanitizedFile) pushRange(rangesByExact, sanitizedFile, range);
          const bundlePath = normalizeBundlePath(parsed.rawFile, baseUrl);
          if (bundlePath) pushRange(rangesByBundlePath, bundlePath, range);
        }
        break;
      }
    }
  }

  return { byExact, byBundlePath, byBasename, rangesByExact, rangesByBundlePath };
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

function extractJsErrorFramesWithRawLines(
  stack: string | undefined,
  index: DebugIdIndex,
  baseUrl?: string,
): Array<Readonly<{ frame: JsErrorFrameV2; rawLine: number }>> {
  if (!stack) return [];
  const entries: Array<Readonly<{ frame: JsErrorFrameV2; rawLine: number }>> = [];
  for (const line of stack.split(/\r?\n/u)) {
    if (entries.length >= MAX_FRAMES) break;
    const parsed = parseSingleStackLine(line);
    if (!parsed) continue;
    const file = sanitizeFrameFile(parsed.rawFile, baseUrl);
    const bundlePath = normalizeBundlePath(parsed.rawFile, baseUrl);
    const resolved = resolveFrameDebugLocation(
      index,
      file,
      bundlePath,
      parsed.line,
      baseUrl,
    );
    entries.push({
      rawLine: parsed.line,
      frame: Object.freeze({
        ...(file ? { file } : {}),
        ...(bundlePath ? { bundlePath } : {}),
        ...(parsed.functionName ? { functionName: parsed.functionName } : {}),
        line: resolved.line,
        column: parsed.column,
        ...(resolved.debugId ? { debugId: resolved.debugId } : {}),
      }),
    });
  }
  return entries;
}

export function extractJsErrorFrames(
  stack: string | undefined,
  baseUrl?: string,
): readonly JsErrorFrameV2[] {
  if (!stack) return Object.freeze([]);
  const index = collectDebugIdIndex(baseUrl);
  return Object.freeze(
    extractJsErrorFramesWithRawLines(stack, index, baseUrl).map((e) => e.frame),
  );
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
  line?: number;
  frames?: readonly JsErrorFrameV2[];
}> {
  const index = collectDebugIdIndex(options.baseUrl);
  const parsedEntries = extractJsErrorFramesWithRawLines(
    stack,
    index,
    options.baseUrl,
  );
  const parsedFrames = parsedEntries.map((entry) => entry.frame);
  const explicitFile = options.explicitFile
    ? sanitizeFrameFile(options.explicitFile, options.baseUrl)
    : undefined;
  const explicitBundlePath = options.explicitFile
    ? normalizeBundlePath(options.explicitFile, options.baseUrl)
    : undefined;
  const hasValidExplicitLine =
    Number.isSafeInteger(options.explicitLine) && Number(options.explicitLine) >= 1;
  const explicitResolved =
    explicitFile || explicitBundlePath
      ? hasValidExplicitLine
        ? resolveFrameDebugLocation(
            index,
            explicitFile ?? options.explicitFile,
            explicitBundlePath,
            Number(options.explicitLine),
            options.baseUrl,
          )
        : {
            debugId: findDebugId(
              index,
              explicitFile ?? options.explicitFile,
              explicitBundlePath,
              options.baseUrl,
            ),
            line: undefined,
          }
      : { debugId: undefined, line: undefined };
  const explicitDebugId = explicitResolved.debugId;

  if (
    parsedFrames.length === 0 &&
    (explicitFile || explicitBundlePath) &&
    hasValidExplicitLine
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
        line: explicitResolved.line ?? Number(options.explicitLine),
        column: col,
        ...(explicitDebugId ? { debugId: explicitDebugId } : {}),
      }),
    );
  }

  // Top-level fields all describe one frame. Match both raw and calibrated line so
  // lineOffset > 0 (e.g. merged chunks / WeChat define wrappers) keeps location & debugId aligned.
  const location = options.primaryLocation;
  const primaryEntry =
    (location &&
      parsedEntries.find(
        (entry) =>
          entry.frame.file === location.sourceUrl &&
          (entry.rawLine === location.line || entry.frame.line === location.line) &&
          entry.frame.column === location.column,
      )) ||
    parsedEntries[0];
  const primaryFrame = primaryEntry?.frame ?? parsedFrames[0];
  const hasExplicitSource = Boolean(explicitFile || explicitBundlePath);
  const bundlePath = hasExplicitSource
    ? explicitBundlePath
    : primaryFrame?.bundlePath;
  const debugId = hasExplicitSource ? explicitDebugId : primaryFrame?.debugId;
  const resolvedLine = hasExplicitSource
    ? explicitResolved.line
    : primaryFrame?.line;

  return Object.freeze({
    ...(bundlePath ? { bundlePath } : {}),
    ...(debugId ? { debugId } : {}),
    ...(resolvedLine !== undefined ? { line: resolvedLine } : {}),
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
