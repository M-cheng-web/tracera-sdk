import {
  boundedText,
  normalizeErrorValue,
  resolveJsErrorDebugMetadata,
  safeSerializeUnknown,
  type EventCandidate,
} from "@tracera/internal-core";
import {
  sanitizeUrl,
  type ErrorSourceLocationV2,
  type JsonObject,
} from "@tracera/protocol";

const V8_STACK_FRAME =
  /^\s*at\s+(?:.+?\s+\()?((?:https?:\/\/|\/|\.\/|\.\.\/)[^()\s]+):(\d+):(\d+)\)?\s*$/u;
const FIREFOX_SAFARI_STACK_FRAME =
  /@((?:https?:\/\/|\/|\.\/|\.\.\/)[^()\s]+):(\d+):(\d+)\s*$/u;

function currentPageUrl(): string | undefined {
  try {
    return location.href;
  } catch {
    return undefined;
  }
}

function sourceLocation(
  source: string,
  line: number,
  column: number,
  baseUrl?: string,
): ErrorSourceLocationV2 | undefined {
  if (
    !Number.isSafeInteger(line) ||
    line < 1 ||
    !Number.isSafeInteger(column) ||
    column < 0
  ) {
    return undefined;
  }
  const sourceUrl = sanitizeUrl(source, baseUrl);
  return sourceUrl ? { sourceUrl, line, column } : undefined;
}

export function extractBrowserErrorSourceLocation(
  stack: string | undefined,
  baseUrl = currentPageUrl(),
): ErrorSourceLocationV2 | undefined {
  if (!stack) return undefined;
  for (const frame of stack.split(/\r?\n/u).slice(0, 64)) {
    const match =
      frame.match(V8_STACK_FRAME) ?? frame.match(FIREFOX_SAFARI_STACK_FRAME);
    if (!match) continue;
    const location = sourceLocation(
      match[1] ?? "",
      Number(match[2]),
      Number(match[3]),
      baseUrl,
    );
    if (location) return location;
  }
  return undefined;
}

function errorEventSourceLocation(
  event: ErrorEvent,
): ErrorSourceLocationV2 | undefined {
  return sourceLocation(
    event.filename || "",
    event.lineno,
    event.colno,
    currentPageUrl(),
  );
}

const CHUNK_LOAD_ERROR_PATTERN =
  /ChunkLoadError|Loading (?:CSS )?chunk [^\s]+ failed|Failed to fetch dynamically imported module|Importing a module script failed/iu;

function normalizeChunkLoadName(
  errorName: string,
  message: string,
): string {
  if (
    (errorName === "Error" || errorName === "TypeError") &&
    CHUNK_LOAD_ERROR_PATTERN.test(message)
  ) {
    return "ChunkLoadError";
  }
  return errorName;
}

export function createErrorData(
  error: unknown,
  severity: "warning" | "error" | "fatal",
  extra?: JsonObject,
  explicitSource?: Readonly<{
    file?: string;
    line?: number;
    column?: number;
  }>,
): JsonObject {
  const normalized = normalizeErrorValue(error);
  const errorName = normalizeChunkLoadName(normalized.errorName, normalized.message);
  const baseUrl = currentPageUrl();
  const inferredLocation = extractBrowserErrorSourceLocation(
    normalized.stack,
    baseUrl,
  );
  const debugMetadata = resolveJsErrorDebugMetadata(normalized.stack, {
    ...(baseUrl ? { baseUrl } : {}),
    ...(inferredLocation ? { primaryLocation: inferredLocation } : {}),
    ...(explicitSource?.file ? { explicitFile: explicitSource.file } : {}),
    ...(explicitSource?.line !== undefined
      ? { explicitLine: explicitSource.line }
      : {}),
    ...(explicitSource?.column !== undefined
      ? { explicitColumn: explicitSource.column }
      : {}),
  });
  return {
    ...(inferredLocation ?? {}),
    ...(debugMetadata.bundlePath
      ? { bundlePath: debugMetadata.bundlePath }
      : {}),
    ...(debugMetadata.debugId ? { debugId: debugMetadata.debugId } : {}),
    ...(debugMetadata.frames?.length
      ? { frames: debugMetadata.frames as unknown as JsonObject[] }
      : {}),
    ...(extra ?? {}),
    ...(debugMetadata.line !== undefined &&
    (inferredLocation?.line !== undefined ||
      explicitSource?.line !== undefined)
      ? { line: debugMetadata.line }
      : {}),
    severity,
    ...normalized,
    errorName,
  };
}

export function installErrorCollector(options: Readonly<{
  emit: (candidate: EventCandidate) => void;
  onConsoleWarn?: (message: string) => void;
  /** Skips formatting entirely when nothing would be collected. */
  shouldCaptureConsole?: () => boolean;
  pageUrl: () => string | undefined;
}>): () => void {
  const candidate = (name: string, data: JsonObject): EventCandidate => {
    const pageUrl = options.pageUrl();
    return {
      type: "error",
      name,
      ...(pageUrl ? { pageUrl } : {}),
      data,
    };
  };
  const onError = (event: ErrorEvent) => {
    try {
      const explicitLocation = errorEventSourceLocation(event);
      const file = event.filename;
      options.emit(
        candidate(
          "javascript",
          createErrorData(
            event.error ?? event.message,
            "error",
            {
              ...(explicitLocation ?? {}),
            },
            file
              ? {
                  file,
                  line: event.lineno,
                  column: event.colno,
                }
              : undefined,
          ),
        ),
      );
    } catch {
      // A hostile Error object must not create a second host-visible error.
    }
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    try {
      options.emit(
        candidate(
          "unhandled_rejection",
          createErrorData(event.reason, "error"),
        ),
      );
    } catch {
      // Telemetry must not replace or amplify the host rejection.
    }
  };
  const onResource = (event: Event) => {
    try {
      const target = event.target;
      if (
        !(target instanceof HTMLElement) ||
        target === document.documentElement
      ) {
        return;
      }
      const source =
        "src" in target
          ? String((target as HTMLElement & { src?: string }).src ?? "")
          : "href" in target
            ? String((target as HTMLElement & { href?: string }).href ?? "")
            : "";
      const sourceUrl = sanitizeUrl(source, location.href);
      options.emit(
        candidate("resource", {
          severity: "error",
          tagName: target.tagName.slice(0, 40),
          ...(sourceUrl ? { sourceUrl } : {}),
        }),
      );
    } catch {
      // Resource observation is isolated from the host dispatch path.
    }
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  window.addEventListener("error", onResource, true);

  // Kept out of the wrappers: a return inside their finally blocks would
  // swallow the host's return value or exception.
  const observeConsoleError = (args: unknown[]): void => {
    try {
      if (options.shouldCaptureConsole?.() === false) return;
      const message = boundedText(
        args
          .map((entry) =>
            entry instanceof Error
              ? entry.message
              : safeSerializeUnknown(entry),
          )
          .join(" "),
        2_000,
      );
      const firstError = args.find((entry): entry is Error => entry instanceof Error);
      if (firstError) {
        const errorData = createErrorData(firstError, "error");
        options.emit(
          candidate("console", {
            ...errorData,
            severity: "error",
            message: message || String(errorData.message ?? ""),
          }),
        );
      } else {
        options.emit(candidate("console", { severity: "error", message }));
      }
    } catch {
      // Telemetry formatting must not replace a host console exception.
    }
  };
  const observeConsoleWarn = (args: unknown[]): void => {
    try {
      if (options.shouldCaptureConsole?.() === false) return;
      const message = boundedText(
        args
          .map((entry) =>
            entry instanceof Error
              ? entry.message
              : safeSerializeUnknown(entry),
          )
          .join(" "),
        300,
      );
      if (message) options.onConsoleWarn?.(message);
    } catch {
      // Console warn breadcrumb capture must remain isolated.
    }
  };

  const original = console.error;
  const patched: typeof console.error = function (
    this: Console,
    ...args: unknown[]
  ): void {
    try {
      return Reflect.apply(original, this, args);
    } finally {
      observeConsoleError(args);
    }
  };
  console.error = patched;

  const originalWarn = console.warn;
  let patchedWarn: typeof console.warn | null = null;
  if (options.onConsoleWarn) {
    patchedWarn = function (this: Console, ...args: unknown[]): void {
      try {
        return Reflect.apply(originalWarn, this, args);
      } finally {
        observeConsoleWarn(args);
      }
    };
    console.warn = patchedWarn;
  }

  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    window.removeEventListener("error", onResource, true);
    if (console.error === patched) console.error = original;
    if (patchedWarn && console.warn === patchedWarn) console.warn = originalWarn;
  };
}
