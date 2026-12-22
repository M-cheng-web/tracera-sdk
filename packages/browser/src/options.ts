import {
  TRACERA_PROTOCOL_LIMITS,
  canonicalJsonBytes,
  parseJsonObject,
  resolveSdkRoutes,
  type JsonObject,
} from "@tracera/protocol";
import type {
  BlankScreenOptions,
  ClickOptions,
  PerformanceOptions,
  ResolvedTraceraOptions,
  TraceraOptions,
} from "./types";
import {
  SESSION_DEFAULT_IDLE_TIMEOUT_MS,
  SESSION_MAX_IDLE_TIMEOUT_MS,
  SESSION_MIN_IDLE_TIMEOUT_MS,
  defaultSessionScope,
  normalizeLocalCollectionPolicy,
} from "@tracera/internal-core";

export class TraceraConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceraConfigError";
  }
}

function assertObjectKeys(
  value: unknown,
  allowed: readonly string[],
  field: string,
): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TraceraConfigError(`${field} must be an object`);
  }
  const allowedKeys = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unknown) throw new TraceraConfigError(`${field}.${unknown} is not supported`);
}

function optionalBoolean(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new TraceraConfigError(`${field} must be a boolean`);
  }
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  field: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new TraceraConfigError(`${field} must be an integer between ${minimum} and ${maximum}`);
  }
  return resolved;
}

function optionalCanonicalText(
  value: string | undefined,
  field: string,
  maximum: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (!value || value !== value.trim() || Array.from(value).length > maximum) {
    throw new TraceraConfigError(`${field} is invalid`);
  }
  return value;
}

function performanceOptions(
  value: boolean | PerformanceOptions | undefined,
): false | Required<PerformanceOptions> {
  if (value === false) return false;
  if (value !== undefined && value !== true && (typeof value !== "object" || Array.isArray(value))) {
    throw new TraceraConfigError("integrations.performance must be a boolean or object");
  }
  const source = typeof value === "object" ? value : {};
  assertObjectKeys(source, ["navigation", "resource", "webVitals"], "integrations.performance");
  optionalBoolean(source.navigation, "integrations.performance.navigation");
  optionalBoolean(source.resource, "integrations.performance.resource");
  optionalBoolean(source.webVitals, "integrations.performance.webVitals");
  return Object.freeze({
    navigation: source.navigation ?? true,
    resource: source.resource ?? false,
    webVitals: source.webVitals ?? true,
  });
}

function clickOptions(
  value: boolean | ClickOptions | undefined,
): false | Required<ClickOptions> {
  if (value === false) return false;
  if (value !== undefined && value !== true && (typeof value !== "object" || Array.isArray(value))) {
    throw new TraceraConfigError("integrations.click must be a boolean or object");
  }
  if (typeof value === "object") assertObjectKeys(value, ["attribute"], "integrations.click");
  const attribute = typeof value === "object" ? value.attribute : undefined;
  const resolved = attribute ?? "data-tracera-track-id";
  if (!/^data-[a-z0-9-]{1,80}$/.test(resolved)) {
    throw new TraceraConfigError("integrations.click.attribute is invalid");
  }
  return Object.freeze({ attribute: resolved });
}

function blankScreenOptions(
  value: boolean | BlankScreenOptions | undefined,
): false | Required<BlankScreenOptions> {
  if (!value) return false;
  if (value !== true && (typeof value !== "object" || Array.isArray(value))) {
    throw new TraceraConfigError("integrations.blankScreen must be a boolean or object");
  }
  const source = typeof value === "object" ? value : {};
  assertObjectKeys(
    source,
    ["threshold", "intervalMs", "maxDurationMs", "points"],
    "integrations.blankScreen",
  );
  const threshold = source.threshold ?? 0.2;
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 1) {
    throw new TraceraConfigError("integrations.blankScreen.threshold is invalid");
  }
  return Object.freeze({
    threshold,
    intervalMs: boundedInteger(source.intervalMs, 3_000, 1_000, 30_000, "blankScreen.intervalMs"),
    maxDurationMs: boundedInteger(source.maxDurationMs, 30_000, 3_000, 120_000, "blankScreen.maxDurationMs"),
    points: boundedInteger(source.points, 9, 4, 25, "blankScreen.points"),
  });
}

export function normalizeOptions(options: TraceraOptions): ResolvedTraceraOptions {
  assertObjectKeys(
    options,
    ["serverUrl", "authentication", "accessKey", "appVersion", "environment", "user", "session", "collection", "integrations", "batch", "requestExtensions", "hooks", "tags", "optOut", "debug"],
    "options",
  );
  let serverUrl: string;
  try {
    serverUrl = resolveSdkRoutes(options.serverUrl).serverUrl;
  } catch (error) {
    throw new TraceraConfigError(error instanceof Error ? error.message : "serverUrl is invalid");
  }
  const authentication = options.authentication ?? "tracera";
  if (!new Set(["tracera", "custom"]).has(authentication)) {
    throw new TraceraConfigError("authentication is invalid");
  }
  const accessKey = optionalCanonicalText(options.accessKey, "accessKey", 256);
  if (authentication === "tracera" && !accessKey) {
    throw new TraceraConfigError("accessKey is required for Tracera authentication");
  }
  const tags: JsonObject = options.tags
    ? parseJsonObject(options.tags, "options.tags")
    : {};
  if (canonicalJsonBytes(tags) > 32 * 1024) {
    throw new TraceraConfigError("options.tags exceeds 32768 UTF-8 bytes");
  }
  const requestExtensions =
    options.requestExtensions === undefined
      ? undefined
      : parseJsonObject(
          options.requestExtensions,
          "options.requestExtensions",
        );
  if (
    requestExtensions !== undefined &&
    canonicalJsonBytes(requestExtensions) >
      TRACERA_PROTOCOL_LIMITS.requestExtensionsBytes
  ) {
    throw new TraceraConfigError(
      `options.requestExtensions exceeds ${TRACERA_PROTOCOL_LIMITS.requestExtensionsBytes} UTF-8 bytes`,
    );
  }
  const integrations = options.integrations ?? {};
  const user = options.user ?? {};
  const session = options.session ?? {};
  const batch = options.batch ?? {};
  const hooks = options.hooks ?? {};
  assertObjectKeys(user, ["id", "name"], "user");
  assertObjectKeys(session, ["idleTimeoutMs", "scope"], "session");
  assertObjectKeys(
    integrations,
    ["pageView", "http", "errors", "performance", "click", "exposure", "blankScreen"],
    "integrations",
  );
  assertObjectKeys(batch, ["maxEvents", "flushIntervalMs"], "batch");
  assertObjectKeys(
    hooks,
    ["resolvePageIdentity", "checkRequest", "beforeEvent", "resolveRequestHeaders", "beforeBeacon"],
    "hooks",
  );
  for (const key of ["pageView", "http", "errors", "exposure"] as const) {
    optionalBoolean(integrations[key], `integrations.${key}`);
  }
  optionalBoolean(options.optOut, "optOut");
  optionalBoolean(options.debug, "debug");
  for (const key of ["resolvePageIdentity", "checkRequest", "beforeEvent", "resolveRequestHeaders", "beforeBeacon"] as const) {
    if (hooks[key] !== undefined && typeof hooks[key] !== "function") {
      throw new TraceraConfigError(`hooks.${key} must be a function`);
    }
  }
  const userId = optionalCanonicalText(user.id, "user.id", 200);
  const userName = optionalCanonicalText(user.name, "user.name", 200);
  if (userName && !userId) {
    throw new TraceraConfigError("user.id is required when user.name is set");
  }
  const environment = optionalCanonicalText(options.environment, "environment", 80);
  const appVersion = optionalCanonicalText(
    options.appVersion,
    "appVersion",
    128,
  );
  const explicitScope = optionalCanonicalText(session.scope, "session.scope", 200);
  let collection;
  try {
    collection = normalizeLocalCollectionPolicy({
      collection: options.collection,
    });
  } catch (error) {
    throw new TraceraConfigError(
      error instanceof Error ? error.message : "collection is invalid",
    );
  }
  return Object.freeze({
    serverUrl,
    authentication,
    ...(accessKey ? { accessKey } : {}),
    ...(environment ? { environment } : {}),
    ...(appVersion ? { appVersion } : {}),
    ...(userId ? { userId } : {}),
    ...(userName ? { userName } : {}),
    idleTimeoutMs: boundedInteger(
      session.idleTimeoutMs,
      SESSION_DEFAULT_IDLE_TIMEOUT_MS,
      SESSION_MIN_IDLE_TIMEOUT_MS,
      SESSION_MAX_IDLE_TIMEOUT_MS,
      "session.idleTimeoutMs",
    ),
    sessionScope: explicitScope ?? defaultSessionScope(serverUrl),
    collection,
    integrations: Object.freeze({
      pageView: integrations.pageView ?? true,
      http: integrations.http ?? true,
      errors: integrations.errors ?? true,
      performance: performanceOptions(integrations.performance),
      click: clickOptions(integrations.click),
      exposure: integrations.exposure ?? true,
      blankScreen: blankScreenOptions(integrations.blankScreen),
    }),
    batch: Object.freeze({
      maxEvents: boundedInteger(batch.maxEvents, 10, 1, 100, "batch.maxEvents"),
      flushIntervalMs: boundedInteger(batch.flushIntervalMs, 5_000, 500, 60_000, "batch.flushIntervalMs"),
    }),
    ...(requestExtensions === undefined ? {} : { requestExtensions }),
    hooks: Object.freeze({ ...hooks }),
    tags,
    optOut: options.optOut ?? false,
    debug: options.debug ?? false,
  });
}
